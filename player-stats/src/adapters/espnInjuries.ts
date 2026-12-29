/**
 * ESPN's free injury list -> our InjuredPlayer list. Shape confirmed by the GitHub probe:
 *   { injuries: [ { id, displayName, injuries: [ { status: "Out" | "Day-To-Day", athlete: { id, displayName } } ] } ] }
 * Other statuses are ignored. A missing top-level list is a ParseError (ESPN changed its format).
 */

import { createLogger, Logger } from '../logger';
import { ParseError } from '../errors';
import { InjuredPlayer, InjuryFeed } from '../domain/types';
import { JsonGetter } from './espnFeed';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const STATUS: Record<string, InjuredPlayer['status']> = { out: 'out', 'day-to-day': 'day_to_day' };

export function parseInjuries(body: unknown): InjuredPlayer[] {
  const teams = obj(body)?.injuries;
  if (!Array.isArray(teams)) {
    throw new ParseError('ESPN injuries has no injuries list');
  }
  const found = new Map<number, InjuredPlayer>();
  for (const team of teams) {
    for (const raw of list(obj(team)?.injuries)) {
      const entry = obj(raw);
      const athlete = obj(entry?.athlete);
      const id = Number(athlete?.id);
      const status = typeof entry?.status === 'string' ? STATUS[entry.status.toLowerCase()] : undefined;
      if (!entry || !Number.isFinite(id) || !status) {
        continue;
      }
      const name = typeof athlete?.displayName === 'string' ? athlete.displayName : `player ${id}`;
      const known = found.get(id);
      if (!known || status === 'out') {
        found.set(id, { personId: id, name, status });
      }
    }
  }
  return [...found.values()];
}

export class EspnInjuryFeed implements InjuryFeed {
  constructor(
    private readonly http: JsonGetter,
    private readonly log: Logger = createLogger('espn_injuries'),
  ) {}

  async getInjured(): Promise<InjuredPlayer[]> {
    const body = await this.http.getJson('https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries');
    const injured = parseInjuries(body);
    this.log.info('espn_injuries_read', { players: injured.length });
    return injured;
  }
}
