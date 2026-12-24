/**
 * Structured JSON logging (no dependencies).
 *
 * Every log call prints ONE line of JSON, e.g.
 *   {"ts":"2026-12-21T17:00:00.000Z","level":"INFO","logger":"probe","event":"probe_started","ctx":{...}}
 *
 * Why JSON lines instead of console.log text:
 *   - GitHub Actions logs become searchable ("show me every ERROR").
 *   - The same lines can later feed a dashboard without re-parsing text.
 *
 * Pro tip: the `event` is a short constant name (probe_started). Put the
 * changing values in `ctx`. Constant names can be counted and alerted on;
 * sentences with numbers baked in cannot.
 *
 * Severity guide used across this project:
 *   DEBUG  noisy internals (raw payload shapes, per-request timing)
 *   INFO   normal milestones (run started, 12 games found, alert sent)
 *   WARN   recoverable trouble (a retry, a fallback, partial data)
 *   ERROR  something failed and a human should look
 */

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
export type LogContext = Record<string, unknown>;

const LEVEL_ORDER: Record<LogLevel, number> = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };

export interface Logger {
  debug(event: string, ctx?: LogContext): void;
  info(event: string, ctx?: LogContext): void;
  warn(event: string, ctx?: LogContext): void;
  error(event: string, ctx?: LogContext): void;
}

export interface LoggerOptions {
  /** Where finished lines go. Tests pass their own; production writes to stdout. */
  sink?: (line: string) => void;
  minLevel?: LogLevel;
  now?: () => Date;
}

/** Errors do not serialise to JSON by default, so we turn them into plain objects. */
function jsonReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, cause: value.cause };
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return value;
}

function levelFromEnv(raw: string | undefined): LogLevel {
  const upper = (raw ?? 'INFO').toUpperCase();
  return upper in LEVEL_ORDER ? (upper as LogLevel) : 'INFO';
}

function stdoutSink(line: string): void {
  process.stdout.write(`${line}\n`);
}

export function createLogger(name: string, options: LoggerOptions = {}): Logger {
  const sink = options.sink ?? stdoutSink;
  const minLevel = options.minLevel ?? levelFromEnv(process.env.LOG_LEVEL);
  const now = options.now ?? (() => new Date());

  const write = (level: LogLevel, event: string, ctx?: LogContext): void => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) {
      return;
    }
    const record: Record<string, unknown> = {
      ts: now().toISOString(),
      level,
      logger: name,
      event,
    };
    if (ctx && Object.keys(ctx).length > 0) {
      record.ctx = ctx;
    }
    let line: string;
    try {
      line = JSON.stringify(record, jsonReplacer);
    } catch (err) {
      // Only a circular reference can reach here. Logging must never crash the bot.
      if (!(err instanceof TypeError)) {
        throw err;
      }
      line = JSON.stringify({
        ts: record.ts,
        level,
        logger: name,
        event,
        ctx: { logging_error: 'context could not be serialised' },
      });
    }
    sink(line);
  };

  return {
    debug: (event, ctx) => write('DEBUG', event, ctx),
    info: (event, ctx) => write('INFO', event, ctx),
    warn: (event, ctx) => write('WARN', event, ctx),
    error: (event, ctx) => write('ERROR', event, ctx),
  };
}
