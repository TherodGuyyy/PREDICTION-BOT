/**
 * A small, careful JSON-over-HTTP client.
 *
 * What it does for every request:
 *   1. Gives up on a request that hangs (timeout).
 *   2. Retries temporary trouble (dropped connection, 429, 5xx) with
 *      EXPONENTIAL BACKOFF: wait 1s, then 2s, then 4s... plus a little random
 *      jitter so many callers do not all retry at the same instant.
 *   3. Does NOT retry permanent trouble (403 blocked, 404 not found).
 *   4. Raises a specific error type for each failure (see errors.ts).
 *
 * Everything that touches the outside world (fetch, sleep, randomness) is
 * passed in, so tests can run it with fakes: no internet, no real waiting.
 * This idea is called dependency injection.
 */

import { AccessDeniedError, HttpStatusError, NetworkError, ParseError } from './errors';
import { createLogger, Logger } from './logger';

export interface HttpDeps {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Logger;
}

export interface HttpOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const ACCESS_STATUSES = new Set([401, 403]);

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** True for "the request did not complete" failures (as opposed to a bug in our code). */
function isNetworkFailure(err: unknown): boolean {
  if (err instanceof TypeError) {
    return true; // Node's fetch reports dropped connections as TypeError("fetch failed")
  }
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

export class JsonHttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly log: Logger;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;

  constructor(deps: HttpDeps = {}, options: HttpOptions = {}) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.random = deps.random ?? Math.random;
    this.log = deps.logger ?? createLogger('http');
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 1000;
    this.maxDelayMs = options.maxDelayMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.headers = { Accept: 'application/json', ...(options.headers ?? {}) };
  }

  /** Waits base * 2^attempt (capped), plus up to 25% random jitter. */
  private backoffDelay(attempt: number): number {
    const exponential = Math.min(this.baseDelayMs * 2 ** attempt, this.maxDelayMs);
    return Math.round(exponential * (1 + this.random() * 0.25));
  }

  /** Honours the server's own "Retry-After: N seconds" hint when it sends one. */
  private retryAfterMs(response: Response): number | undefined {
    const raw = response.headers.get('retry-after');
    if (!raw) {
      return undefined;
    }
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, this.maxDelayMs) : undefined;
  }

  async getJson(url: string): Promise<unknown> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const isLastAttempt = attempt === this.maxRetries;
      let response: Response;

      try {
        response = await this.fetchFn(url, {
          headers: this.headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (!isNetworkFailure(err)) {
          throw err; // a genuine bug: do not hide it behind a retry
        }
        if (isLastAttempt) {
          throw new NetworkError(url, { cause: err });
        }
        const delayMs = this.backoffDelay(attempt);
        this.log.warn('http_retry', { url, attempt: attempt + 1, delayMs, reason: 'network' });
        await this.sleep(delayMs);
        continue;
      }

      if (RETRY_STATUSES.has(response.status) && !isLastAttempt) {
        const delayMs = this.retryAfterMs(response) ?? this.backoffDelay(attempt);
        this.log.warn('http_retry', { url, attempt: attempt + 1, delayMs, status: response.status });
        await this.sleep(delayMs);
        continue;
      }

      if (ACCESS_STATUSES.has(response.status)) {
        throw new AccessDeniedError(url, response.status);
      }
      if (!response.ok) {
        throw new HttpStatusError(url, response.status);
      }

      try {
        return await response.json();
      } catch (err) {
        if (!(err instanceof SyntaxError)) {
          throw err;
        }
        throw new ParseError(`Response from ${url} was not valid JSON`, { cause: err });
      }
    }
    // The loop always returns or throws; this line only satisfies the compiler.
    throw new NetworkError(url);
  }
}
