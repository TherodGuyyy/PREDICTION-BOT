/**
 * Turns ESPN's raw JSON into our own clean types. Pure functions: no network, no files.
 *
 * ESPN shapes used here (confirmed by the GitHub probe on 2026-12-24 unless marked "assumed"):
 *   scoreboard  { events: [ { id, date, status.type.{state,completed}, season.type (assumed),
 *                 competitions: [ { competitors: [ { homeAway, score, team: { id, abbreviation } } ] } ] } ] }
 *   summary     { header: { id, competitions: [ { date, status, competitors: [...same as above...] } ] },
 *                 boxscore: { players: [ { team: { id }, statistics: [ { keys: string[14],
 *                   athletes: [ { athlete: { id, displayName }, starter, didNotPlay (assumed),
 *                                 stats: string[14] } ] } ] } ] } }
 *
 * Anything missing that we truly need raises ParseError (the data source changed and a human must
 * look). Single players or games that are merely odd are skipped and counted, never silently invented.
 */

import { ParseError } from '../errors';
import { Boxscore, GameKind, GameStatus, PlayerLine, ScheduledGame, TeamRef } from '../domain/types';

type Json = Record<string, unknown>;

function obj(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

const KIND_BY_ESPN_SEASON_TYPE: Record<number, GameKind> = { 1: 'preseason', 2: 'regular', 3: 'playoffs', 5: 'playin' };

function statusOf(type: Json | undefined): GameStatus {
  if (type?.completed === true || type?.state === 'post') {
    return 'final';
  }
  return type?.state === 'in' ? 'live' : 'scheduled';
}

interface Competitor {
  home: boolean;
  team: TeamRef;
  score: number;
}

function competitors(competition: Json | undefined): [Competitor, Competitor] | undefined {
  const parsed: Competitor[] = [];
  for (const raw of arr(competition?.competitors)) {
    const c = obj(raw);
    const team = obj(c?.team);
    const id = num(team?.id);
    const tricode = str(team?.abbreviation);
    if (!c || id === undefined || !tricode) {
      return undefined;
    }
    parsed.push({ home: c.homeAway === 'home', team: { id, tricode }, score: num(c.score) ?? 0 });
  }
  const home = parsed.find((c) => c.home);
  const away = parsed.find((c) => !c.home);
  return home && away ? [home, away] : undefined;
}

export interface ScoreboardParse {
  games: ScheduledGame[];
  skipped: number;
}

export function parseScoreboard(body: unknown): ScoreboardParse {
  const events = obj(body)?.events;
  if (!Array.isArray(events)) {
    throw new ParseError('ESPN scoreboard has no events list');
  }
  const games: ScheduledGame[] = [];
  let skipped = 0;
  for (const raw of events) {
    const event = obj(raw);
    const pair = competitors(obj(arr(event?.competitions)[0]));
    const id = str(event?.id);
    const startUtc = str(event?.date);
    if (!event || !id || !startUtc || !pair) {
      skipped += 1;
      continue;
    }
    const seasonType = num(obj(event.season)?.type);
    games.push({
      gameId: id,
      kind: (seasonType !== undefined && KIND_BY_ESPN_SEASON_TYPE[seasonType]) || 'other',
      status: statusOf(obj(obj(event.status)?.type)),
      startUtc,
      home: pair[0].team,
      away: pair[1].team,
    });
  }
  return { games, skipped };
}

/** "3-8" (made-attempted) -> 3 */
function made(text: unknown): number | undefined {
  const first = typeof text === 'string' ? text.split('-')[0] : undefined;
  return num(first);
}

const REQUIRED_KEYS = ['minutes', 'points', 'rebounds', 'assists', 'steals', 'blocks', 'turnovers', 'fouls'] as const;
const THREES_KEY = 'threePointFieldGoalsMade-threePointFieldGoalsAttempted';

export interface BoxscoreParse {
  boxscore: Boxscore;
  skippedPlayers: number;
}

export function parseBoxscore(body: unknown): BoxscoreParse {
  const root = obj(body);
  const header = obj(root?.header);
  const competition = obj(arr(header?.competitions)[0]);
  const pair = competitors(competition);
  const gameId = str(header?.id);
  const startUtc = str(competition?.date);
  if (!root || !gameId || !startUtc || !pair) {
    throw new ParseError('ESPN game summary is missing its header, teams or start time');
  }
  const [home, away] = pair;
  const lines: PlayerLine[] = [];
  let skippedPlayers = 0;

  for (const rawTeam of arr(obj(root.boxscore)?.players)) {
    const team = obj(rawTeam);
    const teamId = num(obj(team?.team)?.id);
    const side = teamId === home.team.id ? home : teamId === away.team.id ? away : undefined;
    const block = obj(arr(team?.statistics)[0]);
    if (!side || !block) {
      throw new ParseError(`ESPN box score team block not recognised (team ${String(teamId)})`);
    }
    const keys = arr(block.keys).map((k) => String(k));
    const at = (key: string): number => keys.indexOf(key);
    for (const key of [...REQUIRED_KEYS, THREES_KEY]) {
      if (at(key) < 0) {
        throw new ParseError(`ESPN box score has no "${key}" column (columns: ${keys.join(', ')})`);
      }
    }
    const opponent = side === home ? away : home;

    for (const rawPlayer of arr(block.athletes)) {
      const entry = obj(rawPlayer);
      const athlete = obj(entry?.athlete);
      const personId = num(athlete?.id);
      const stats = arr(entry?.stats);
      const minutes = num(stats[at('minutes')]);
      if (!entry || personId === undefined || entry.didNotPlay === true || minutes === undefined || minutes <= 0) {
        skippedPlayers += 1; // did not play, or an unreadable row
        continue;
      }
      const read = (key: string): number | undefined => num(stats[at(key)]);
      const threes = made(stats[at(THREES_KEY)]);
      const values = REQUIRED_KEYS.map((k) => read(k));
      if (threes === undefined || values.some((v) => v === undefined)) {
        skippedPlayers += 1;
        continue;
      }
      lines.push({
        gameId,
        startUtc,
        personId,
        name: str(athlete?.displayName) ?? `player ${personId}`,
        teamId: side.team.id,
        teamTricode: side.team.tricode,
        opponentTricode: opponent.team.tricode,
        isHome: side === home,
        started: entry.starter === true,
        minutes,
        points: read('points') as number,
        rebounds: read('rebounds') as number,
        assists: read('assists') as number,
        steals: read('steals') as number,
        blocks: read('blocks') as number,
        threes,
        turnovers: read('turnovers') as number,
        fouls: read('fouls') as number,
      });
    }
  }

  return {
    boxscore: {
      gameId,
      status: statusOf(obj(obj(competition?.status)?.type)),
      startUtc,
      home: { ...home.team, score: home.score },
      away: { ...away.team, score: away.score },
      lines,
    },
    skippedPlayers,
  };
}
