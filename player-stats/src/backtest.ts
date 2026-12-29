/**
 * Walk-forward check of the player projection on every game we have saved.
 * Each player-game is projected using ONLY that player's earlier games, then compared with
 * what happened. Prints bias, error and calibration, and compares a few settings.
 * Run: npx tsx src/backtest.ts
 */

import { readFileSync } from 'node:fs';
import { ladderThresholds } from './domain/alerts';
import { probAtLeast } from './domain/distribution';
import { DEFAULT_SETTINGS, getStat, project, ProjectionSettings, StatKey } from './domain/projection';
import { PlayerLine } from './domain/types';

const STATS: StatKey[] = ['points', 'rebounds', 'assists', 'threes'];
const lines: PlayerLine[] = JSON.parse(readFileSync('data/history.json', 'utf8'));
lines.sort((a, b) => (a.startUtc < b.startUtc ? -1 : 1));

interface Row { stat: StatKey; mean: number; actual: number; minutes: number; actualMinutes: number; probs: Array<[number, boolean]>; simple: number; start: boolean; home: boolean }

function run(settings: ProjectionSettings): Row[] {
  const byPlayer = new Map<number, PlayerLine[]>();
  const rows: Row[] = [];
  for (const line of lines) {
    const past = byPlayer.get(line.personId) ?? [];
    if (past.length >= settings.minGames && line.minutes >= 8) {
      for (const stat of STATS) {
        const p = project(past, stat, {}, settings);
        if (p === 'not_enough_games') continue;
        const last10 = past.slice(-10);
        const simple = last10.reduce((s, g) => s + getStat(g, stat), 0) / last10.length;
        const actual = getStat(line, stat);
        rows.push({
          stat, mean: p.dist.mean, actual, minutes: p.minutes, actualMinutes: line.minutes, simple,
          probs: ladderThresholds(stat, p.dist.mean).map((n) => [probAtLeast(p.dist, n), actual >= n] as [number, boolean]),
          start: line.started, home: line.isHome,
        });
      }
    }
    past.push(line);
    byPlayer.set(line.personId, past);
  }
  return rows;
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
function brier(rows: Row[]): number { return avg(rows.flatMap((r) => r.probs.map(([p, o]) => (p - (o ? 1 : 0)) ** 2))); }

function describe(label: string, rows: Row[]): void {
  console.log(`\n== ${label}: ${rows.length / STATS.length} player-games`);
  for (const stat of STATS) {
    const rs = rows.filter((r) => r.stat === stat);
    console.log(`${stat.padEnd(9)} bias(actual-proj) ${(avg(rs.map((r) => r.actual - r.mean))).toFixed(2)}  MAE model ${avg(rs.map((r) => Math.abs(r.actual - r.mean))).toFixed(2)} vs last10-avg ${avg(rs.map((r) => Math.abs(r.actual - r.simple))).toFixed(2)}  brier ${brier(rs).toFixed(4)}`);
  }
  console.log(`overall brier ${brier(rows).toFixed(4)}`);
}

const base = run(DEFAULT_SETTINGS);
describe('current settings', base);

console.log('\nBias by how big the projection is (is the model too low for stars?)');
for (const stat of STATS) {
  const rs = base.filter((r) => r.stat === stat).sort((a, b) => a.mean - b.mean);
  const third = Math.floor(rs.length / 3);
  const parts = [rs.slice(0, third), rs.slice(third, 2 * third), rs.slice(2 * third)];
  console.log(stat, parts.map((p) => `proj ${avg(p.map((r) => r.mean)).toFixed(1)} -> actual ${avg(p.map((r) => r.actual)).toFixed(1)}`).join('  |  '));
}

console.log('\nCalibration of the three ladder rungs (said vs happened)');
for (let rung = 0; rung < 3; rung += 1) {
  const pairs = base.map((r) => r.probs[rung]!);
  console.log(`rung ${rung}: said ${avg(pairs.map((p) => p[0])).toFixed(3)} happened ${avg(pairs.map((p) => (p[1] ? 1 : 0))).toFixed(3)}`);
}
console.log('\nCalibration by probability bucket');
const all = base.flatMap((r) => r.probs);
for (let b = 0; b < 10; b += 1) {
  const bucket = all.filter(([p]) => Math.min(9, Math.floor(p * 10)) === b);
  if (bucket.length > 20) console.log(`${b / 10}-${(b + 1) / 10}: n=${bucket.length} said ${avg(bucket.map((x) => x[0])).toFixed(2)} happened ${avg(bucket.map((x) => (x[1] ? 1 : 0))).toFixed(2)}`);
}

console.log('\nMinutes: projected vs actual (starters / bench)');
for (const start of [true, false]) {
  const rs = base.filter((r) => r.stat === 'points' && r.start === start);
  console.log(start ? 'starters' : 'bench   ', rs.length, `proj ${avg(rs.map((r) => r.minutes)).toFixed(1)} actual ${avg(rs.map((r) => r.actualMinutes)).toFixed(1)}`);
}
console.log('Home vs away points: ', ['home', 'away'].map((k) => { const rs = base.filter((r) => r.stat === 'points' && r.home === (k === 'home')); return `${k} bias ${avg(rs.map((r) => r.actual - r.mean)).toFixed(2)}`; }).join(' | '));

console.log('\nSettings comparison (lower brier is better)');
for (const priorMinutes of [0, 10, 30, 120]) {
  for (const halfLifeGames of [4, 6, 10, 20]) {
    const rows = run({ ...DEFAULT_SETTINGS, priorMinutes, halfLifeGames });
    console.log(`priorMinutes ${String(priorMinutes).padStart(3)} halfLife ${String(halfLifeGames).padStart(2)}: brier ${brier(rows).toFixed(4)}  pointsBias ${avg(rows.filter((r) => r.stat === 'points').map((r) => r.actual - r.mean)).toFixed(2)}`);
  }
}
