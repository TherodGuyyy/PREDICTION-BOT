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
  section: Section;
  /** How much higher our projection is than a context-free one (0.08 = 8% higher), averaged over points, rebounds, assists. */
  edge: number;
}

export type Section = 'step_up' | 'headliner' | 'radar';

/** What we know about tonight beyond the player's own history. All optional. */
export interface PickContext {
  absence?: ReadonlyMap<number, AbsenceInfo>;
  defence?: ReadonlyMap<string, number>;
  injured?: ReadonlyMap<number, 'out' | 'day_to_day'>;
}

export interface AlertSettings {
  /** A player must have played within this many days to count as active. */
  activeWithinDays: number;
  /** Headliners: well-known scorers (points per game at or above this), kept for their rebounds/assists. */
  headlinerMinPpg: number;
  maxHeadliners: number;
  minHeadlinerMinutes: number;
  /** Under the radar: listed-by-bookmakers but unfashionable players. */
  radarMinPpg: number;
  radarMinMinutes: number;
  radarMaxMinutes: number;
  maxRadar: number;
  /** Step-up: a bench player taking over from a high scorer who is out. */
  minStepUpMinutes: number;
  starOutPpg: number;
  minStepUpLoad: number;
  maxStepUps: number;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = {
  activeWithinDays: 10,
  headlinerMinPpg: 20,
  maxHeadliners: 4,
  minHeadlinerMinutes: 28,
  radarMinPpg: 8,
  radarMinMinutes: 22,
  radarMaxMinutes: 34,
  maxRadar: 8,
  minStepUpMinutes: 18,
  starOutPpg: 15,
  minStepUpLoad: 15,
  maxStepUps: 5,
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
      const uplifts: number[] = [];
      let minutes = 0;
      for (const stat of ALERT_STATS) {
        const factor = contextFactor(stat, tier, absentLoad, defence);
        const projection = project(lines, stat, { opponentFactor: factor });
        if (projection === 'not_enough_games') {
          break;
        }
        if (stat !== 'threes') uplifts.push(factor - 1);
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
      const ppg = base.recentAverage;
      const edge = uplifts.length > 0 ? uplifts.reduce((a, b) => a + b, 0) / uplifts.length : 0;
      let section: Section | undefined;
      if (stepUp && minutes >= settings.minStepUpMinutes) section = 'step_up';
      else if (ppg >= settings.headlinerMinPpg && minutes >= settings.minHeadlinerMinutes) section = 'headliner';
      else if (ppg >= settings.radarMinPpg && ppg < settings.headlinerMinPpg && minutes >= settings.radarMinMinutes && minutes <= settings.radarMaxMinutes) section = 'radar';
      if (statPicks.length === 0 || !section) {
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
        section,
        edge,
        ...(injuredStatus === 'day_to_day' ? { injuredTonight: 'day_to_day' as const } : {}),
      });
    }
  }
  const inSection = (name: Section) => picks.filter((p) => p.section === name);
  const stepUps = inSection('step_up').sort((a, b) => b.absentLoad - a.absentLoad || b.minutes - a.minutes).slice(0, settings.maxStepUps);
  const headliners = inSection('headliner').sort((a, b) => b.minutes - a.minutes).slice(0, settings.maxHeadliners);
  // under the radar: ranked by what the model sees that a plain average would not
  const radar = inSection('radar').sort((a, b) => b.edge - a.edge || b.minutes - a.minutes).slice(0, settings.maxRadar);
  return [...stepUps, ...headliners, ...radar];
}

export const STEP_UP_MARK = '\u2B50'; // star

const HEADLINER_ORDER: readonly StatKey[] = ['rebounds', 'assists', 'points', 'threes'];

const SECTION_TITLES: Record<Section, string> = {
  step_up: `${STEP_UP_MARK} STEP-UPS: bench players taking over from a high scorer who is out`,
  headliner: 'HEADLINERS: the big names (their rebounds and assists come first, points last)',
  radar: 'UNDER THE RADAR: solid players the market watches less (best "extra" from tonight\'s situation first)',
};

function playerBlock(p: PlayerPick): string[] {
  const mark = p.section === 'step_up' ? `${STEP_UP_MARK} ` : '';
  const why: string[] = [];
  if (p.stepUpFor.length > 0) why.push(`STEP-UP: ${p.stepUpFor.map((s) => `${s.name} out (${s.ppg.toFixed(0)} ppg)`).join(', ')}`);
  else if (p.absentLoad >= 10) why.push(`teammates out (${p.absentLoad.toFixed(0)} ppg missing)`);
  if (p.defence >= 0.03) why.push('weak defence ahead');
  else if (p.defence <= -0.03) why.push('tough defence ahead');
  if (p.section === 'radar' && p.edge >= 0.03) why.push(`model sees ${(p.edge * 100).toFixed(0)}% more than his plain average`);
  if (p.injuredTonight) why.push('day-to-day, may not play');
  const lines = [`${mark}${p.name} (${p.teamTricode} ${p.isHome ? 'vs' : '@'} ${p.opponentTricode}), about ${Math.round(p.minutes)} min${why.length ? ` [${why.join('; ')}]` : ''}`];
  const stats = p.section === 'headliner' ? HEADLINER_ORDER.map((k) => p.stats.find((s) => s.stat === k)).filter((s): s is StatPick => !!s) : p.stats;
  for (const s of stats) {
    const ladder = s.rungs.map((r) => `${r.atLeast}+ ${Math.round(r.probability * 100)}%`).join(' | ');
    lines.push(`  ${s.stat}: avg ${s.recentAverage.toFixed(1)}, proj ${s.mean.toFixed(1)}  ->  ${ladder}`);
  }
  lines.push('');
  return lines;
}

export function formatAlert(picks: readonly PlayerPick[], dateLabel: string): string {
  if (picks.length === 0) {
    return `NBA player stats ${dateLabel}: no games or not enough recent data today.`;
  }
  const stepUps = picks.filter((p) => p.section === 'step_up');
  const lines: string[] = [];
  if (stepUps.length > 0) {
    const outNames = [...new Set(stepUps.flatMap((p) => p.stepUpFor.map((s) => s.name)))];
    // First line shows in the phone notification, so the star is visible before opening the chat.
    lines.push(`${STEP_UP_MARK} STEP-UP ALERT: ${stepUps.length} bench player${stepUps.length > 1 ? 's' : ''} getting extra minutes (${outNames.join(', ')} out)`, '');
  }
  lines.push(`NBA player stats for ${dateLabel}`, 'Chance of reaching each number (our estimate from recent games, not a bookmaker line):', '');
  for (const section of ['step_up', 'headliner', 'radar'] as const) {
    const group = picks.filter((p) => p.section === section);
    if (group.length === 0) continue;
    lines.push(`--- ${SECTION_TITLES[section]} ---`, '');
    for (const p of group) lines.push(...playerBlock(p));
  }
  lines.push('Estimates only. Results are tracked so the model can learn from hits and misses.');
  return lines.join('\n');
}

/** P(stat <= k), exported for the grader so both sides use one definition. */
export function probAtMost(mean: number, r: number, k: number): number {
  return cdf({ mean, r }, k);
}
