/**
 * Specific error types, one per kind of failure.
 *
 * Why not just `throw new Error("...")` everywhere? Because the code that
 * catches an error needs to know WHAT went wrong to react correctly:
 *   - NetworkError      -> worth retrying, then skip this source
 *   - AccessDeniedError -> retrying is pointless; the source is blocking us
 *   - ParseError        -> the source changed its format; a human must fix the parser
 * A blanket "catch everything" would treat all three the same and hide real bugs.
 */

export class PlayerStatsError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The request never got an answer (connection dropped, timed out). */
export class NetworkError extends PlayerStatsError {
  constructor(
    readonly url: string,
    options?: { cause?: unknown },
  ) {
    super(`Network failure calling ${url}`, options);
  }
}

/** The server answered, but with a failing HTTP status. */
export class HttpStatusError extends PlayerStatsError {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`HTTP ${status} from ${url}`);
  }
}

/** 401 / 403: the source is refusing us. Retrying will not help. */
export class AccessDeniedError extends HttpStatusError {}

/** The answer arrived but is not the shape we expect (bad JSON, missing field). */
export class ParseError extends PlayerStatsError {}

/** A required setting (for example a secret in the environment) is missing. */
export class ConfigError extends PlayerStatsError {}
