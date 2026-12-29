/**
 * The learning loop. Every alert we send is saved as a prediction. Once the real box score
 * exists we grade it: did the player reach each threshold, and how good were our percentages?
 *
 * Calibration is the honest test: of all the times we said "about 70%", did it happen about 70%?
 */

import { PlayerPick } from './alerts';
import { PlayerLine } from './types';
import { getStat } from './projection';

export interface LedgerEntry {
  date: string; // US date the alert was for
  gameId: string;
  personId: number;
  name: string;
  stat: string;
  mean: number;
  atLeast: number;
  probability: number;
  stepUp?: boolean; // a bench player taking over from a high scorer who is out
  absentLoad?: number; // points per game of missing teammates behind the adjustment
  defence?: number; // opponent leakiness vs league behind the adjustment
  outcome?: boolean; // filled in when graded
  actual?: number;
}

export function entriesFromPicks(picks: readonly PlayerPick[], date: string): LedgerEntry[] {
  return picks.flatMap((p) =>
    p.stats.flatMap((s) =>
      s.rungs.map((r) => ({ date, gameId: p.gameId, personId: p.personId, name: p.name, stat: s.stat, mean: s.mean, atLeast: r.atLeast, probability: r.probability, stepUp: p.stepUpFor.length > 0, absentLoad: p.absentLoad, defence: p.defence })),
    ),
  );
}

/** Adds results for open entries whose player appears in the finished lines. Returns new array. */
export function gradeEntries(entries: readonly LedgerEntry[], finished: readonly PlayerLine[]): LedgerEntry[] {
  const index = new Map<string, PlayerLine>();
  for (const line of finished) {
    index.set(`${line.gameId}:${line.personId}`, line);
  }
  return entries.map((e) => {
    if (e.outcome !== undefined) {
      return e;
    }
    const line = index.get(`${e.gameId}:${e.personId}`);
    if (!line) {
      return e;
    }
    const actual = getStat(line, e.stat as Parameters<typeof getStat>[1]);
    return { ...e, actual, outcome: actual >= e.atLeast };
  });
}

export interface Report {
  graded: number;
  brier: number | null;
  /** Average probability we gave vs how often it happened, by 10%-wide bucket. */
  buckets: Array<{ from: number; to: number; count: number; said: number; happened: number }>;
}

export function calibrationReport(entries: readonly LedgerEntry[]): Report {
  const graded = entries.filter((e) => e.outcome !== undefined);
  if (graded.length === 0) {
    return { graded: 0, brier: null, buckets: [] };
  }
  const brier = graded.reduce((s, e) => s + (e.probability - (e.outcome ? 1 : 0)) ** 2, 0) / graded.length;
  const buckets = [];
  for (let b = 0; b < 10; b += 1) {
    const inBucket = graded.filter((e) => Math.min(9, Math.floor(e.probability * 10)) === b);
    if (inBucket.length === 0) {
      continue;
    }
    buckets.push({
      from: b / 10,
      to: (b + 1) / 10,
      count: inBucket.length,
      said: inBucket.reduce((s, e) => s + e.probability, 0) / inBucket.length,
      happened: inBucket.filter((e) => e.outcome).length / inBucket.length,
    });
  }
  return { graded: graded.length, brier, buckets };
}

/** Did the step-up picks (the new context feature) do as well as the model claimed? */
export function stepUpScore(entries: readonly LedgerEntry[]): { graded: number; said: number; happened: number } | null {
  const graded = entries.filter((e) => e.stepUp && e.outcome !== undefined);
  if (graded.length < 15) {
    return null;
  }
  return {
    graded: graded.length,
    said: graded.reduce((s, e) => s + e.probability, 0) / graded.length,
    happened: graded.filter((e) => e.outcome).length / graded.length,
  };
}

export function formatStepUpScore(score: ReturnType<typeof stepUpScore>): string {
  return score ? `Step-up picks so far (${score.graded} graded numbers): said ${Math.round(score.said * 100)}% on average, happened ${Math.round(score.happened * 100)}%.` : '';
}

export function formatReport(report: Report): string {
  if (report.graded === 0) {
    return '';
  }
  const rows = report.buckets.map((b) => `  said ${Math.round(b.said * 100)}% -> happened ${Math.round(b.happened * 100)}% (${b.count} cases)`);
  return ['Scorecard so far (' + report.graded + ' graded numbers, Brier ' + (report.brier as number).toFixed(3) + '; coin-flip is 0.250):', ...rows].join('\n');
}
