/**
 * Picks who gets an alert tonight and what the numbers are. Pure: history in, picks out.
 *
 * We have no sportsbook lines (they cost money), so an alert shows each player's OWN realistic
 * range: projected minutes, a projected average, and "chance of at least N" for three N values
 * around that average. Every number is stored in the ledger so it can be graded afterwards.
 */

import { cdf, probAtLeast } from './distribution';
import { project, Projection, StatKey } from './projection';
import { AbsenceInfo, AbsentPlayer } from './context';
import { contextFactor, minutesBoost, Tier, tierOf } from './effects';
import { PlayerLine, ScheduledGame } from './types';

export const ALERT_STATS: readonly StatKey[] = ['points', 'rebounds', 'assists', 'threes'];

export interface Rung {
  atLeast: number;
  probability: number; // chance the player reaches at least this number
}

export interface StatPick {
  stat: StatKey;
  mean: number;
  dispersion: number;
  recentAverage: number;
  rungs: Rung[];
}

export interface PlayerPick {
  personId: number;
  name: string;
  teamTricode: string;
  opponentTricode: string;
  gameId: string;
  isHome: boolean;
  minutes: number; // projected minutes INCLUDING any boost from missing teammates
  stats: StatPick[];
  tier: Tier;
  absentLoad: number; // points per game of missing teammates that fed the adjustment
  defence: number; // opponent leakiness vs league (0.03 = allows 3% more)
  /** Bench/role player expected to take over from a high scorer who is out. */
  stepUpFor: AbsentPlayer[];
  injuredTonight?: 'day_to_day';
}

/** What we know about tonight beyond the player's own history. All optional. */
export interface PickContext {
  absence?: ReadonlyMap<number, AbsenceInfo>;
  defence?: ReadonlyMap<string, number>;
  injured?: ReadonlyMap<number, 'out' | 'day_to_day'>;
}

export interface AlertSettings {
  minProjectedMinutes: number;
  maxPlayers: number;
  /** A player must have played within this many days to count as active. */
  activeWithinDays: number;
  /** A step-up player is shown at a lower minutes bar, because the boost is the whole point. */
  minStepUpMinutes: number;
  /** A "high scorer" for the step-up marker: at least this many points per game, out tonight. */
  starOutPpg: number;
  /** Role players only: step-up needs at least this many points per game of scorers missing. */
  minStepUpLoad: number;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = {
  minProjectedMinutes: 26,
  maxPlayers: 12,
  activeWithinDays: 10,
  minStepUpMinutes: 18,
  starOutPpg: 15,
  minStepUpLoad: 15,
};

/** Three thresholds: roughly 80%, 100% and 125% of the projected mean (at least 1 apart). */
export function ladderThresholds(stat: StatKey, mean: number): number[] {
  const low = Math.max(1, Math.round(mean * 0.8));
  const mid = Math.max(low + 1, Math.round(mean));
  const high = Math.max(mid + 1, Math.round(mean * 1.25));
  void stat;
  return [low, mid, high];
}

export function buildRungs(stat: StatPick['stat'], projection: Projection): Rung[] {
  return ladderThresholds(stat, projection.dist.mean).map((atLeast) => ({
    atLeast,
    probability: probAtLeast(projection.dist, atLeast),
  }));
}

function daysBetween(aIso: string, bIso: string): number {
  return (Date.parse(aIso) - Date.parse(bIso)) / 86_400_000;
}

export function selectPicks(
  games: readonly ScheduledGame[],
  history: readonly PlayerLine[],
  nowIso: string,
  settings: AlertSettings = DEFAULT_ALERT_SETTINGS,
  context: PickContext = {},
): PlayerPick[] {
  const byPlayer = new Map<number, PlayerLine[]>();
  for (const line of history) {
    const list = byPlayer.get(line.personId) ?? [];
    list.push(line);
    byPlayer.set(line.personId, list);
  }
  const picks: PlayerPick[] = [];
  for (const game of games) {
    if (game.status !== 'scheduled') {
      continue;
    }
    for (const lines of byPlayer.values()) {
      const latest = lines.reduce((a, b) => (a.startUtc >= b.startUtc ? a : b));
      const isHome = latest.teamId === game.home.id;
      if ((!isHome && latest.teamId !== game.away.id) || daysBetween(nowIso, latest.startUtc) > settings.activeWithinDays) {
        continue;
      }
      const injuredStatus = context.injured?.get(latest.personId);
      if (injuredStatus === 'out') {
        continue; // he is not playing
      }
      const opponentTricode = isHome ? game.away.tricode : game.home.tricode;
      const base = project(lines, 'points');
      if (base === 'not_enough_games') {
        continue;
      }
      const tier = tierOf(base.recentAverage);
      const absence = context.absence?.get(latest.teamId);
      const own = absence?.absent.find((p) => p.personId === latest.personId);
      const absentLoad = Math.max(0, (absence?.load ?? 0) - (own ? own.ppg * (own.status === 'out' ? 1 : 0.5) : 0));
      const defence = context.defence?.get(opponentTricode) ?? 0;

      const statPicks: StatPick[] = [];
      let minutes = 0;
      for (const stat of ALERT_STATS) {
        const projection = project(lines, stat, { opponentFactor: contextFactor(stat, tier, absentLoad, defence) });
        if (projection === 'not_enough_games') {
          break;
        }
        minutes = projection.minutes;
        statPicks.push({
          stat,
          mean: projection.dist.mean,
          dispersion: projection.dist.r,
          recentAverage: projection.recentAverage,
          rungs: buildRungs(stat, projection),
        });
      }
      minutes += minutesBoost(tier, absentLoad);
      const stars = (absence?.absent ?? []).filter((p) => p.personId !== latest.personId && p.ppg >= settings.starOutPpg && p.status === 'out');
      const stepUp = tier === 'role' && absentLoad >= settings.minStepUpLoad && stars.length > 0;
      const bar = stepUp ? settings.minStepUpMinutes : settings.minProjectedMinutes;
      if (statPicks.length === 0 || minutes < bar) {
        continue;
      }
      picks.push({
        personId: latest.personId,
        name: latest.name,
        teamTricode: latest.teamTricode,
        opponentTricode,
        gameId: game.gameId,
        isHome,
        minutes,
        stats: statPicks,
        tier,
        absentLoad,
        defence,
        stepUpFor: stepUp ? stars : [],
        ...(injuredStatus === 'day_to_day' ? { injuredTonight: 'day_to_day' as const } : {}),
      });
    }
  }
  // step-up players first (that is the news), then by minutes
  const stepUps = picks.filter((p) => p.stepUpFor.length > 0).sort((a, b) => b.absentLoad - a.absentLoad || b.minutes - a.minutes);
  const rest = picks.filter((p) => p.stepUpFor.length === 0).sort((a, b) => b.minutes - a.minutes);
  const stepUpSlots = Math.min(stepUps.length, Math.ceil(settings.maxPlayers / 2));
  return [...stepUps.slice(0, stepUpSlots), ...rest].slice(0, settings.maxPlayers);
}

export const STEP_UP_MARK = '\u2B50'; // star

export function formatAlert(picks: readonly PlayerPick[], dateLabel: string): string {
  if (picks.length === 0) {
    return `NBA player stats ${dateLabel}: no games or not enough recent data today.`;
  }
  const stepUps = picks.filter((p) => p.stepUpFor.length > 0);
  const lines: string[] = [];
  if (stepUps.length > 0) {
    const outNames = [...new Set(stepUps.flatMap((p) => p.stepUpFor.map((s) => s.name)))];
    // First line shows in the phone notification, so the star is visible before opening the chat.
    lines.push(`${STEP_UP_MARK} STEP-UP ALERT: ${stepUps.length} bench player${stepUps.length > 1 ? 's' : ''} getting extra minutes (${outNames.join(', ')} out)`, '');
  }
  lines.push(`NBA player stats for ${dateLabel}`, 'Chance of reaching each number (our estimate from recent games, not a bookmaker line):');
  if (stepUps.length > 0) {
    lines.push(`${STEP_UP_MARK} = bench player taking over from a high scorer who is out`);
  }
  lines.push('');
  for (const p of picks) {
    const mark = p.stepUpFor.length > 0 ? `${STEP_UP_MARK} ` : '';
    const why: string[] = [];
    if (p.stepUpFor.length > 0) why.push(`STEP-UP: ${p.stepUpFor.map((s) => `${s.name} out (${s.ppg.toFixed(0)} ppg)`).join(', ')}`);
    else if (p.absentLoad >= 10) why.push(`teammates out (${p.absentLoad.toFixed(0)} ppg missing)`);
    if (p.defence >= 0.03) why.push('weak defence ahead');
    else if (p.defence <= -0.03) why.push('tough defence ahead');
    if (p.injuredTonight) why.push('day-to-day, may not play');
    lines.push(`${mark}${p.name} (${p.teamTricode} ${p.isHome ? 'vs' : '@'} ${p.opponentTricode}), about ${Math.round(p.minutes)} min${why.length ? ` [${why.join('; ')}]` : ''}`);
    for (const s of p.stats) {
      const ladder = s.rungs.map((r) => `${r.atLeast}+ ${Math.round(r.probability * 100)}%`).join(' | ');
      lines.push(`  ${s.stat}: avg ${s.recentAverage.toFixed(1)}, proj ${s.mean.toFixed(1)}  ->  ${ladder}`);
    }
    lines.push('');
  }
  lines.push('Estimates only. Results are tracked so the model can learn from hits and misses.');
  return lines.join('\n');
}

/** P(stat <= k), exported for the grader so both sides use one definition. */
export function probAtMost(mean: number, r: number, k: number): number {
  return cdf({ mean, r }, k);
}
