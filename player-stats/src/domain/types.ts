/**
 * The plain data shapes the whole bot agrees on.
 *
 * Think of these as the "vocabulary". The data source speaks its own
 * language (NBA's JSON); the adapter translates it into THIS vocabulary once,
 * and every other part of the bot only ever sees these types. If the source
 * changes its format, only the adapter needs fixing.
 */

export type GameStatus = 'scheduled' | 'live' | 'final';

/** Which part of the season a game belongs to (taken from the NBA game id prefix). */
export type GameKind = 'preseason' | 'regular' | 'playin' | 'playoffs' | 'other';

export interface TeamRef {
  id: number;
  tricode: string; // e.g. "LAL"
}

export interface ScheduledGame {
  gameId: string; // e.g. "0022600321"
  kind: GameKind;
  status: GameStatus;
  startUtc: string; // ISO timestamp, e.g. "2026-12-22T00:30:00Z"
  home: TeamRef;
  away: TeamRef;
}

/** One player's numbers in one finished game. Players who did not play are not included. */
export interface PlayerLine {
  gameId: string;
  startUtc: string;
  personId: number;
  name: string;
  teamId: number;
  teamTricode: string;
  opponentTricode: string;
  isHome: boolean;
  started: boolean;
  minutes: number; // decimal minutes, e.g. 28.2
  points: number;
  rebounds: number;
  assists: number;
  steals: number;
  blocks: number;
  threes: number;
  turnovers: number;
  fouls: number;
}

export interface Boxscore {
  gameId: string;
  status: GameStatus;
  startUtc: string;
  home: TeamRef & { score: number };
  away: TeamRef & { score: number };
  lines: PlayerLine[];
}

/** What the rest of the bot needs from "a source of NBA games". Adapters implement this. */
export interface GameFeed {
  /** All games on one calendar day (US date, format YYYY-MM-DD). */
  getGamesOn(date: string): Promise<ScheduledGame[]>;
  getBoxscore(gameId: string): Promise<Boxscore>;
}

/** Where finished player lines are kept between runs (a file today, could be a database later). */
export interface HistoryStore {
  load(): Promise<PlayerLine[]>;
  save(lines: readonly PlayerLine[]): Promise<void>;
}

/** A player ESPN lists as unavailable. We match him to a team through his own game history. */
export interface InjuredPlayer {
  personId: number;
  name: string;
  status: 'out' | 'day_to_day';
}

/** A source of the league-wide injury list. */
export interface InjuryFeed {
  getInjured(): Promise<InjuredPlayer[]>;
}
