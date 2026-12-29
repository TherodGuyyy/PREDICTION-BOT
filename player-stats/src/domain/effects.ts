/**
 * How much context moves a player's numbers. Constants come from a 28,000 player-game study on two
 * seasons (player-stats/research/fit_effects.py, fitted on the first 60%, checked on the last 40%).
 *
 *  - absent teammates: every point per game scored by a missing regular teammate lifts the player's
 *    production by a small percent, much more for role players than stars (they inherit the minutes).
 *  - opponent defence: a defence that leaks more points than the league lifts everyone.
 *
 * We multiply the fitted numbers by SHRINK (< 1) on purpose: effects measured in the past are usually
 * a bit weaker going forward, and being slightly modest is the safer error.
 */

import { StatKey } from './projection';

export type Tier = 'role' | 'mid' | 'star';

export const SHRINK = 0.8;
export const MIN_FACTOR = 0.85;
export const MAX_FACTOR = 1.35;

type Coefficients = { perAbsentPpg: number; perRelDefence: number };
type EffectTable = Record<'points' | 'rebounds' | 'assists', Record<Tier, Coefficients>>;

const FITTED: EffectTable = {
  points: {
    role: { perAbsentPpg: 0.0078, perRelDefence: 0.856 },
    mid: { perAbsentPpg: 0.0036, perRelDefence: 0.641 },
    star: { perAbsentPpg: 0.0018, perRelDefence: 0.595 },
  },
  rebounds: {
    role: { perAbsentPpg: 0.0054, perRelDefence: 0.517 },
    mid: { perAbsentPpg: 0.002, perRelDefence: 0.737 },
    star: { perAbsentPpg: 0.0003, perRelDefence: 0.313 },
  },
  assists: {
    role: { perAbsentPpg: 0.0054, perRelDefence: 0.746 },
    mid: { perAbsentPpg: 0.0028, perRelDefence: 1.087 },
    star: { perAbsentPpg: 0.0012, perRelDefence: 0.706 },
  },
};

/** Extra minutes per point-per-game of absent teammates (from the same study). */
const MINUTES_PER_ABSENT_PPG: Record<Tier, number> = { role: 0.117, mid: 0.051, star: 0.011 };

export function tierOf(pointsPerGame: number): Tier {
  return pointsPerGame < 10 ? 'role' : pointsPerGame < 17 ? 'mid' : 'star';
}

/** Steals, blocks and threes were not fitted separately; threes follow points (a scorer's shooting), others stay neutral. */
function tableFor(stat: StatKey): keyof EffectTable | undefined {
  if (stat === 'points' || stat === 'threes') return 'points';
  if (stat === 'rebounds' || stat === 'assists') return stat;
  return undefined;
}

/** relDefence: opponent points allowed vs league average, as a fraction (0.03 = leaks 3% more). */
export function contextFactor(stat: StatKey, tier: Tier, absentPpg: number, relDefence: number): number {
  const table = tableFor(stat);
  if (!table) {
    return 1;
  }
  const c = FITTED[table][tier];
  const factor = 1 + SHRINK * (c.perAbsentPpg * absentPpg + c.perRelDefence * relDefence);
  return Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, factor));
}

export function minutesBoost(tier: Tier, absentPpg: number): number {
  return SHRINK * MINUTES_PER_ABSENT_PPG[tier] * absentPpg;
}
