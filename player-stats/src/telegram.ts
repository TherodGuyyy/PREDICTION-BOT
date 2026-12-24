/**
 * Sends a message through the Telegram Bot API. This is the ONLY file that knows Telegram exists.
 * Token and chat id come from environment variables (see config.ts), never from files.
 * Retries with exponential backoff on dropped connections, 429 (rate limit) and 5xx.
 */

import { createLogger, Logger } from './logger';
import { AccessDeniedError, HttpStatusError, NetworkError } from './errors';

export interface Notifier {
  send(text: string): Promise<void>;
}

export interface TelegramDeps {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
}

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const TELEGRAM_LIMIT = 4000; // hard limit is 4096 characters per message

/** Splits a long text on line breaks so each part fits in one Telegram message. */
export function splitMessage(text: string, limit: number = TELEGRAM_LIMIT): string[] {
  const parts: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const piece = line.length > limit ? line.slice(0, limit) : line;
    if (current && current.length + piece.length + 1 > limit) {
      parts.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n${piece}` : piece;
    }
  }
  if (current) {
    parts.push(current);
  }
  return parts;
}

export class TelegramNotifier implements Notifier {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: Logger;

  constructor(
    private readonly token: string,
    private readonly chatId: string,
    deps: TelegramDeps = {},
  ) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = deps.logger ?? createLogger('telegram');
  }

  async send(text: string): Promise<void> {
    for (const part of splitMessage(text)) {
      await this.sendOne(part);
    }
  }

  private async sendOne(text: string): Promise<void> {
    const url = `https://api.telegram.org/bot${this.token}/sendMessage`;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      const last = attempt === MAX_RETRIES;
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: this.chatId, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        if (!(err instanceof TypeError) && !(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
          throw err;
        }
        if (last) {
          throw new NetworkError('telegram sendMessage');
        }
        this.log.warn('telegram_network_retry', { attempt: attempt + 1 }); // token is never logged
        await this.sleep(BASE_DELAY_MS * 2 ** attempt);
        continue;
      }
      if (response.ok) {
        this.log.info('telegram_sent', { chars: text.length });
        return;
      }
      if (response.status === 401 || response.status === 403 || response.status === 400 || response.status === 404) {
        throw new AccessDeniedError('telegram sendMessage (check token and chat id)', response.status);
      }
      if (last || (response.status !== 429 && response.status < 500)) {
        throw new HttpStatusError('telegram sendMessage', response.status);
      }
      this.log.warn('telegram_http_retry', { status: response.status, attempt: attempt + 1 });
      await this.sleep(BASE_DELAY_MS * 2 ** attempt);
    }
  }
}
