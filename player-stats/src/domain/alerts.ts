/**
 * Picks who gets an alert tonight and what the numbers are. Pure: history in, picks out.
 *
 * We have no sportsbook lines (they cost money), so an alert shows each player's OWN realistic
 * range: projected minutes, a projected average, and "chance of at least N" for three N values
 * around that average. Every number is stored in the ledger so it can be graded afterwards.
 */

import { cdf, probAtLeast } from './distribution';
import { project, Projection, StatKey } from './projection';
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
  minutes: number;
  stats: StatPick[];
}

export interface AlertSettings {
  minProjectedMinutes: number;
  maxPlayers: number;
  /** A player must have played within this many days to count as active. */
  activeWithinDays: number;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = { minProjectedMinutes: 26, maxPlayers: 12, activeWithinDays: 10 };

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
      const statPicks: StatPick[] = [];
      let minutes = 0;
      for (const stat of ALERT_STATS) {
        const projection = project(lines, stat);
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
      if (statPicks.length === 0 || minutes < settings.minProjectedMinutes) {
        continue;
      }
      picks.push({
        personId: latest.personId,
        name: latest.name,
        teamTricode: latest.teamTricode,
        opponentTricode: isHome ? game.away.tricode : game.home.tricode,
        gameId: game.gameId,
        isHome,
        minutes,
        stats: statPicks,
      });
    }
  }
  return picks.sort((a, b) => b.minutes - a.minutes).slice(0, settings.maxPlayers);
}

export function formatAlert(picks: readonly PlayerPick[], dateLabel: string): string {
  if (picks.length === 0) {
    return `NBA player stats ${dateLabel}: no games or not enough recent data today.`;
  }
  const lines = [`NBA player stats for ${dateLabel}`, 'Chance of reaching each number (our estimate from recent games, not a bookmaker line):', ''];
  for (const p of picks) {
    lines.push(`${p.name} (${p.teamTricode} ${p.isHome ? 'vs' : '@'} ${p.opponentTricode}), about ${Math.round(p.minutes)} min`);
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
