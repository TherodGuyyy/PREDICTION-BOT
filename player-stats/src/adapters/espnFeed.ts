/** ESPN implementation of the GameFeed port: fetches JSON (with retries) and hands it to the parser. */

import { createLogger, Logger } from '../logger';
import { Boxscore, GameFeed, ScheduledGame } from '../domain/types';
import { parseBoxscore, parseScoreboard } from './espnParse';

export interface JsonGetter {
  getJson(url: string): Promise<unknown>;
}

const BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

/** "2026-12-23" -> "20261223" */
export function toEspnDate(isoDate: string): string {
  return isoDate.replace(/-/g, '');
}

export class EspnFeed implements GameFeed {
  constructor(
    private readonly http: JsonGetter,
    private readonly log: Logger = createLogger('espn_feed'),
  ) {}

  async getGamesOn(date: string): Promise<ScheduledGame[]> {
    const body = await this.http.getJson(`${BASE}/scoreboard?dates=${toEspnDate(date)}`);
    const { games, skipped } = parseScoreboard(body);
    this.log.info('espn_scoreboard_read', { date, games: games.length, skipped });
    return games;
  }

  async getBoxscore(gameId: string): Promise<Boxscore> {
    const body = await this.http.getJson(`${BASE}/summary?event=${encodeURIComponent(gameId)}`);
    const { boxscore, skippedPlayers } = parseBoxscore(body);
    this.log.info('espn_boxscore_read', { gameId, players: boxscore.lines.length, skippedPlayers });
    return boxscore;
  }
}
