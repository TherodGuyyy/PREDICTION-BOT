/**
 * Turns a player's recent games into a projection for tonight.
 *
 * The idea in plain words:
 *   1. Minutes: how long will he play?  (recent games count more than old ones)
 *   2. Rate:    how much does he produce per minute?  (also recency-weighted, and
 *               pulled toward a league-typical rate when we have little data, so
 *               a player with 3 games is not trusted like one with 40)
 *   3. Mean = minutes x rate x opponent factor
 *   4. Spread: how swingy is he game to game?  Estimated from his own history,
 *               pulled toward a typical swing for that stat.
 *
 * The result is a NegBin distribution (see distribution.ts) we can ask
 * "what is the chance he gets 25 or more?".
 *
 * No network, no files, no clock. Everything needed is passed in.
 */

import { NegBin } from './distribution';
import { PlayerLine } from './types';

export type StatKey = 'points' | 'rebounds' | 'assists' | 'steals' | 'blocks' | 'threes' | 'turnovers';

export const STAT_KEYS: readonly StatKey[] = ['points', 'rebounds', 'assists', 'steals', 'blocks', 'threes', 'turnovers'];

/** Typical per-minute production of an NBA rotation player. Used only to steady small samples. */
const PRIOR_RATE_PER_MINUTE: Record<StatKey, number> = {
  points: 0.45,
  rebounds: 0.18,
  assists: 0.11,
  steals: 0.033,
  blocks: 0.021,
  threes: 0.06,
  turnovers: 0.06,
};

/** Typical dispersion r per stat (bigger = steadier). Used to steady the swing estimate. */
const PRIOR_DISPERSION: Record<StatKey, number> = {
  points: 14,
  rebounds: 16,
  assists: 18,
  steals: 10,
  blocks: 5,
  threes: 8,
  turnovers: 12,
};

export interface ProjectionSettings {
  halfLifeGames: number; // a game this many games ago counts half as much as the latest
  priorMinutes: number; // "pretend minutes" of league-typical production mixed in (small on purpose)
  priorGames: number; // how many "pretend games" of typical swing to mix in
  minGames: number; // refuse to project with fewer real games than this
  minMinutesForGame: number; // games shorter than this (injury exits, garbage time) are ignored
  maxDispersion: number;
}

export const DEFAULT_SETTINGS: ProjectionSettings = {
  halfLifeGames: 6,
  priorMinutes: 30,
  priorGames: 10,
  minGames: 5,
  minMinutesForGame: 8,
  maxDispersion: 200,
};

export interface Context {
  /** 1 = neutral. 1.05 means tonight's opponent/pace should lift production about 5%. */
  opponentFactor?: number;
  /** Replace the minutes estimate (for example a star is ruled out and this player should play more). */
  minutesOverride?: number;
}

export interface Projection {
  stat: StatKey;
  minutes: number;
  ratePerMinute: number;
  dist: NegBin;
  gamesUsed: number;
  /** Recency-weighted recent average of the raw stat (what a casual fan would call "his average"). */
  recentAverage: number;
}

export type RefuseReason = 'not_enough_games';

export function getStat(line: PlayerLine, stat: StatKey): number {
  return line[stat];
}

/** Newest first, ignoring games where the player barely played. */
function usableGames(history: readonly PlayerLine[], settings: ProjectionSettings): PlayerLine[] {
  return history
    .filter((g) => g.minutes >= settings.minMinutesForGame)
    .sort((a, b) => (a.startUtc < b.startUtc ? 1 : a.startUtc > b.startUtc ? -1 : 0));
}

function weights(count: number, halfLife: number): number[] {
  return Array.from({ length: count }, (_, age) => 0.5 ** (age / halfLife));
}

function weightedMean(values: number[], w: number[]): number {
  const total = w.reduce((s, x) => s + x, 0);
  return values.reduce((s, v, i) => s + v * (w[i] as number), 0) / total;
}

/** Estimates r from mean and variance; a result with no extra swing is treated as a very large r. */
function dispersionFromMoments(mean: number, variance: number, cap: number): number {
  if (variance <= mean) {
    return cap;
  }
  return Math.min(cap, Math.max(1, (mean * mean) / (variance - mean)));
}

export function project(
  history: readonly PlayerLine[],
  stat: StatKey,
  context: Context = {},
  settings: ProjectionSettings = DEFAULT_SETTINGS,
): Projection | RefuseReason {
  const games = usableGames(history, settings);
  if (games.length < settings.minGames) {
    return 'not_enough_games';
  }
  const w = weights(games.length, settings.halfLifeGames);
  const minutesList = games.map((g) => g.minutes);
  const statList = games.map((g) => getStat(g, stat));

  const recentMinutes = weightedMean(minutesList, w);
  const minutes = context.minutesOverride ?? recentMinutes;

  // Rate per minute (recency-weighted), steadied toward the league-typical rate ONLY when
  // the player's real minutes are few. The pull is priorMinutes / (priorMinutes + his total
  // minutes), so a 20-game player is barely touched and a 5-game player is touched a little.
  const weightedStat = statList.reduce((s, v, i) => s + v * (w[i] as number), 0);
  const weightedMinutes = minutesList.reduce((s, v, i) => s + v * (w[i] as number), 0);
  const totalMinutes = minutesList.reduce((s, v) => s + v, 0);
  const prior = PRIOR_RATE_PER_MINUTE[stat];
  const pull = settings.priorMinutes / (settings.priorMinutes + totalMinutes);
  const rate = (1 - pull) * (weightedStat / weightedMinutes) + pull * prior;

  const mean = Math.max(0.05, minutes * rate * (context.opponentFactor ?? 1));

  // Game-to-game swing, from his own history, steadied toward a typical value.
  const recentAverage = weightedMean(statList, w);
  const weightedVar = weightedMean(statList.map((v) => (v - recentAverage) ** 2), w);
  const sumW = w.reduce((s, x) => s + x, 0);
  const sumW2 = w.reduce((s, x) => s + x * x, 0);
  const effectiveGames = (sumW * sumW) / sumW2;
  const ownR = dispersionFromMoments(recentAverage, weightedVar, settings.maxDispersion);
  const trust = effectiveGames / (effectiveGames + settings.priorGames);
  const r = Math.exp(trust * Math.log(ownR) + (1 - trust) * Math.log(PRIOR_DISPERSION[stat]));

  return { stat, minutes, ratePerMinute: rate, dist: { mean, r }, gamesUsed: games.length, recentAverage };
}
