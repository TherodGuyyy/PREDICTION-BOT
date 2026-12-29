/**
 * Turns raw history + the injury list into the two context numbers the projection uses:
 *   - absence per team:  how many points per game of regular players are missing tonight
 *   - defence per team:  how leaky each defence has been lately, relative to the league
 * Pure functions: no internet, no files.
 */

import { InjuredPlayer, PlayerLine } from './types';

export const REGULAR_MIN_GAMES = 5;
export const REGULAR_MIN_MINUTES = 18;
export const RECENT_DAYS = 21; // gone longer than this: already visible in the team's recent form
export const DAY_TO_DAY_WEIGHT = 0.5;
export const DEFENCE_GAMES = 10;
export const DEFENCE_MIN_GAMES = 5;

export interface AbsentPlayer {
  personId: number;
  name: string;
  ppg: number;
  status: InjuredPlayer['status'];
}

export interface AbsenceInfo {
  load: number; // points per game of missing regulars (day-to-day counts half)
  absent: AbsentPlayer[];
}

function groupBy<T, K>(items: readonly T[], key: (t: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const list = map.get(key(item)) ?? [];
    list.push(item);
    map.set(key(item), list);
  }
  return map;
}

/** Team id -> absence info, for every team that has at least one missing regular. */
export function absenceByTeam(injured: readonly InjuredPlayer[], history: readonly PlayerLine[], nowIso: string): Map<number, AbsenceInfo> {
  const byPlayer = groupBy(history, (l) => l.personId);
  const result = new Map<number, AbsenceInfo>();
  for (const player of injured) {
    const lines = (byPlayer.get(player.personId) ?? []).slice().sort((a, b) => (a.startUtc < b.startUtc ? -1 : 1));
    const recent = lines.slice(-10);
    const latest = recent[recent.length - 1];
    if (!latest || recent.length < REGULAR_MIN_GAMES) continue;
    const mpg = recent.reduce((s, l) => s + l.minutes, 0) / recent.length;
    const daysAway = (Date.parse(nowIso) - Date.parse(latest.startUtc)) / 86_400_000;
    if (mpg < REGULAR_MIN_MINUTES || daysAway > RECENT_DAYS) continue;
    const ppg = recent.reduce((s, l) => s + l.points, 0) / recent.length;
    const info = result.get(latest.teamId) ?? { load: 0, absent: [] };
    info.load += (player.status === 'out' ? 1 : DAY_TO_DAY_WEIGHT) * ppg;
    info.absent.push({ personId: player.personId, name: player.name, ppg, status: player.status });
    result.set(latest.teamId, info);
  }
  return result;
}

/** Team tricode -> how many points more (as a fraction of the league average) it has allowed recently. */
export function defenceByTeam(history: readonly PlayerLine[]): Map<string, number> {
  const teamGames = new Map<string, { startUtc: string; tricode: string; opponent: string; points: number }>();
  for (const l of history) {
    const key = `${l.gameId}:${l.teamTricode}`;
    const entry = teamGames.get(key) ?? { startUtc: l.startUtc, tricode: l.teamTricode, opponent: l.opponentTricode, points: 0 };
    entry.points += l.points;
    teamGames.set(key, entry);
  }
  const games = [...teamGames.values()];
  if (games.length === 0) return new Map();
  const league = games.reduce((s, g) => s + g.points, 0) / games.length;
  // points ALLOWED by team T = points scored by T's opponents against T
  const allowed = groupBy(games, (g) => g.opponent);
  const result = new Map<string, number>();
  for (const [tricode, list] of allowed) {
    const recent = list.slice().sort((a, b) => (a.startUtc < b.startUtc ? -1 : 1)).slice(-DEFENCE_GAMES);
    if (recent.length < DEFENCE_MIN_GAMES) continue;
    result.set(tricode, recent.reduce((s, g) => s + g.points, 0) / recent.length / league - 1);
  }
  return result;
}
