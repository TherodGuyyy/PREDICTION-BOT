/**
 * One daily run, with every outside thing passed in (feed, stores, notifier, clock).
 *
 *   1. Catch up: read finished games since the last run and add every player's line to history.
 *   2. Grade: check earlier predictions against what really happened.
 *   3. Predict: project today's players, send the alert, save the predictions.
 *
 * A bad single game or day is logged and skipped. Only failing to send the alert fails the run.
 */

import { formatAlert, PickContext, selectPicks } from './domain/alerts';
import { absenceByTeam, defenceByTeam } from './domain/context';
import { calibrationReport, entriesFromPicks, formatReport, formatStepUpScore, gradeEntries, stepUpScore } from './domain/ledger';
import { GameFeed, HistoryStore, InjuryFeed, PlayerLine } from './domain/types';
import { PlayerStatsError } from './errors';
import { Logger } from './logger';
import { Notifier } from './telegram';
import { LedgerStore, SentMarker } from './store';

export interface PipelineDeps {
  feed: GameFeed;
  /** Optional: without it (or if it fails) alerts still go out, just without injury context. */
  injuries?: InjuryFeed;
  history: HistoryStore;
  ledger: LedgerStore;
  notifier: Notifier;
  /** Optional: stops a second trigger on the same day from sending the alert again. */
  sent?: SentMarker;
  /** Send even if today's alert already went out (manual runs). */
  force?: boolean;
  log: Logger;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
}

const HISTORY_KEEP_DAYS = 90;
const PAUSE_MS = 400; // be polite to the free ESPN service

/** The US Eastern calendar date (NBA "game day"), e.g. "2026-12-23". */
export function easternDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function listDates(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    dates.push(d);
  }
  return dates;
}

export async function catchUp(deps: PipelineDeps, history: PlayerLine[], today: string, backfillDays: number): Promise<PlayerLine[]> {
  const known = new Set(history.map((l) => l.gameId));
  const yesterday = addDays(today, -1);
  const lastEt = history.length > 0 ? easternDate(new Date(history.reduce((m, l) => (l.startUtc > m ? l.startUtc : m), ''))) : undefined;
  // Re-read the last known day too, in case that day was only partly finished last time.
  const from = lastEt && lastEt >= addDays(yesterday, -backfillDays) ? lastEt : addDays(yesterday, -backfillDays + 1);
  const added: PlayerLine[] = [];
  for (const date of listDates(from, yesterday)) {
    let games;
    try {
      games = await deps.feed.getGamesOn(date);
    } catch (err) {
      if (!(err instanceof PlayerStatsError)) {
        throw err;
      }
      deps.log.warn('scoreboard_failed', { date, error: err.message });
      continue;
    }
    await deps.sleep(PAUSE_MS);
    for (const game of games.filter((g) => g.status === 'final' && !known.has(g.gameId) && g.kind !== 'preseason')) {
      try {
        const box = await deps.feed.getBoxscore(game.gameId);
        added.push(...box.lines);
        known.add(game.gameId);
      } catch (err) {
        if (!(err instanceof PlayerStatsError)) {
          throw err;
        }
        deps.log.warn('boxscore_failed', { gameId: game.gameId, error: err.message });
      }
      await deps.sleep(PAUSE_MS);
    }
  }
  deps.log.info('catch_up_done', { newLines: added.length });
  return [...history, ...added];
}

/** Injuries (who is out) and opponent defence. A failure only means a plainer alert, never a missing one. */
export async function buildContext(deps: PipelineDeps, history: PlayerLine[], nowIso: string): Promise<PickContext> {
  const context: PickContext = { defence: defenceByTeam(history) };
  if (!deps.injuries) {
    return context;
  }
  try {
    const injured = await deps.injuries.getInjured();
    context.absence = absenceByTeam(injured, history, nowIso);
    context.injured = new Map(injured.map((p) => [p.personId, p.status]));
    deps.log.info('injury_context_built', { injured: injured.length, teamsWithAbsences: context.absence.size });
  } catch (err) {
    if (!(err instanceof PlayerStatsError)) {
      throw err;
    }
    deps.log.warn('injuries_unavailable', { error: err.message });
  }
  return context;
}

export async function runDaily(deps: PipelineDeps, backfillDays: number): Promise<void> {
  const now = deps.now();
  const today = easternDate(now);
  const cutoff = new Date(now.getTime() - HISTORY_KEEP_DAYS * 86_400_000).toISOString();

  const loaded = await deps.history.load();
  const history = (await catchUp(deps, loaded, today, backfillDays)).filter((l) => l.startUtc >= cutoff);
  await deps.history.save(history);
  deps.log.info('history_saved', { lines: history.length });

  const graded = gradeEntries(await deps.ledger.load(), history);

  let todays;
  try {
    todays = await deps.feed.getGamesOn(today);
  } catch (err) {
    if (!(err instanceof PlayerStatsError)) {
      throw err;
    }
    deps.log.error('todays_games_failed', { error: err.message });
    await deps.ledger.save(graded);
    return;
  }

  if (deps.sent && !deps.force && (await deps.sent.lastSent()) === today) {
    deps.log.info('alert_already_sent_today', { date: today });
    await deps.ledger.save(graded);
    return;
  }

  const context = await buildContext(deps, history, now.toISOString());
  const picks = selectPicks(todays, history, now.toISOString(), undefined, context);
  const scorecard = formatReport(calibrationReport(graded));
  const stepUps = formatStepUpScore(stepUpScore(graded));
  await deps.notifier.send([formatAlert(picks, today), scorecard, stepUps].filter(Boolean).join('\n\n'));

  await deps.sent?.markSent(today);
  const fresh = entriesFromPicks(picks, today);
  await deps.ledger.save([...graded.filter((e) => e.date !== today), ...fresh]);
  deps.log.info('run_complete', { picks: picks.length, ledgerRows: fresh.length });
}
