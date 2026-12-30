import { formatAlert, ladderThresholds, selectPicks } from '../src/domain/alerts';
import { calibrationReport, entriesFromPicks, gradeEntries } from '../src/domain/ledger';
import { Boxscore, PlayerLine, ScheduledGame } from '../src/domain/types';
import { loadConfig } from '../src/config';
import { ConfigError, HttpStatusError, AccessDeniedError } from '../src/errors';
import { addDays, easternDate, runDaily, PipelineDeps } from '../src/pipeline';
import { splitMessage, TelegramNotifier } from '../src/telegram';
import { LedgerEntry } from '../src/domain/ledger';

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function line(over: Partial<PlayerLine> & { n: number }): PlayerLine {
  const day = String(10 + over.n).padStart(2, '0');
  return {
    gameId: `g${over.n}`, startUtc: `2026-12-${day}T00:00:00Z`, personId: 7, name: 'Steady Star', teamId: 13, teamTricode: 'LAL',
    opponentTricode: 'BOS', isHome: true, started: true, minutes: 34, points: 20, rebounds: 6, assists: 5, steals: 1, blocks: 0,
    threes: 2, turnovers: 2, fouls: 2, ...over,
  };
}
const history = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => line({ n, points: 18 + (n % 3) * 3 }));
const game: ScheduledGame = { gameId: 'today1', kind: 'regular', status: 'scheduled', startUtc: '2026-12-24T01:00:00Z', home: { id: 13, tricode: 'LAL' }, away: { id: 2, tricode: 'BOS' } };

describe('alerts', () => {
  it('ladder rises and stays whole numbers', () => {
    const t = ladderThresholds('points', 20);
    expect(t).toEqual([16, 20, 25]);
    expect(ladderThresholds('threes', 0.4).every((x, i, a) => i === 0 || x > (a[i - 1] as number))).toBe(true);
  });

  it('projects a steady player with falling probabilities up the ladder', () => {
    const picks = selectPicks([game], history, '2026-12-24T10:00:00Z');
    expect(picks).toHaveLength(1);
    const pts = picks[0]!.stats.find((s) => s.stat === 'points')!;
    expect(pts.mean).toBeGreaterThan(17);
    expect(pts.mean).toBeLessThan(23);
    const p = pts.rungs.map((r) => r.probability);
    expect(p[0]!).toBeGreaterThan(p[1]!);
    expect(p[1]!).toBeGreaterThan(p[2]!);
  });

  it('skips inactive players, low-minute players and finished games', () => {
    expect(selectPicks([game], history, '2027-02-01T00:00:00Z')).toHaveLength(0);
    expect(selectPicks([game], history.map((l) => ({ ...l, minutes: 12 })), '2026-12-24T10:00:00Z')).toHaveLength(0);
    expect(selectPicks([{ ...game, status: 'final' }], history, '2026-12-24T10:00:00Z')).toHaveLength(0);
  });

  it('formats a readable message', () => {
    const text = formatAlert(selectPicks([game], history, '2026-12-24T10:00:00Z'), '2026-12-24');
    expect(text).toContain('Steady Star (LAL vs BOS)');
    expect(text).toContain('points:');
  });
});

describe('ledger', () => {
  it('grades entries and builds a scorecard', () => {
    const picks = selectPicks([game], history, '2026-12-24T10:00:00Z');
    const entries = entriesFromPicks(picks, '2026-12-24');
    const result = line({ n: 20, gameId: 'today1', points: 30, rebounds: 1 });
    const graded = gradeEntries(entries, [result]);
    expect(graded.every((e) => e.outcome !== undefined)).toBe(true);
    const pts = graded.filter((e) => e.stat === 'points');
    expect(pts.every((e) => e.outcome === true)).toBe(true);
    const report = calibrationReport(graded);
    expect(report.graded).toBe(graded.length);
    expect(report.brier).not.toBeNull();
    expect(calibrationReport(entries).graded).toBe(0);
  });
});

describe('telegram', () => {
  const ok = { ok: true, status: 200 } as Response;
  it('splits long text at line breaks', () => {
    const parts = splitMessage(['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)].join('\n'), 70);
    expect(parts).toEqual([`${'a'.repeat(30)}\n${'b'.repeat(30)}`, 'c'.repeat(30)]);
  });
  it('retries a rate limit then succeeds, never leaking the token', async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const fetchFn = (async (url: string) => { calls.push(url); return calls.length === 1 ? ({ ok: false, status: 429 } as Response) : ok; }) as unknown as typeof fetch;
    await new TelegramNotifier('SECRET', '99', { fetchFn, sleep: async (ms) => { sleeps.push(ms); }, logger: quiet }).send('hi');
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([1000]);
  });
  it('refuses to retry a bad token and hides it in the error', async () => {
    const fetchFn = (async () => ({ ok: false, status: 401 }) as Response) as unknown as typeof fetch;
    const err = await new TelegramNotifier('SECRET', '99', { fetchFn, sleep: async () => {}, logger: quiet }).send('hi').catch((e) => e);
    expect(err).toBeInstanceOf(AccessDeniedError);
    expect(String(err.message)).not.toContain('SECRET');
  });
  it('gives up after repeated server errors', async () => {
    const fetchFn = (async () => ({ ok: false, status: 503 }) as Response) as unknown as typeof fetch;
    await expect(new TelegramNotifier('T', '1', { fetchFn, sleep: async () => {}, logger: quiet }).send('x')).rejects.toBeInstanceOf(HttpStatusError);
  });
});

describe('config', () => {
  it('requires the two secrets', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(loadConfig({ PLAYER_BOT_TELEGRAM_TOKEN: 't', PLAYER_BOT_TELEGRAM_CHAT_ID: 'c' }).backfillDays).toBe(21);
  });
});

describe('dates', () => {
  it('uses the US Eastern day and adds days across month ends', () => {
    expect(easternDate(new Date('2026-12-24T03:00:00Z'))).toBe('2026-12-23');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('runDaily', () => {
  function setup(opts: { failBoxscore?: boolean } = {}) {
    const sent: string[] = [];
    let savedHistory: readonly PlayerLine[] = [];
    let savedLedger: readonly LedgerEntry[] = [];
    const finishedGame: ScheduledGame = { ...game, gameId: 'old1', status: 'final' };
    const box: Boxscore = {
      gameId: 'old1', status: 'final', startUtc: '2026-12-23T01:00:00Z',
      home: { id: 13, tricode: 'LAL', score: 100 }, away: { id: 2, tricode: 'BOS', score: 90 },
      lines: [line({ n: 9, gameId: 'old1', startUtc: '2026-12-23T01:00:00Z' })],
    };
    const deps: PipelineDeps = {
      feed: {
        getGamesOn: async (d) => (d === '2026-12-24' ? [game] : d === '2026-12-23' ? [finishedGame] : []),
        getBoxscore: async () => { if (opts.failBoxscore) { throw new HttpStatusError('espn', 500); } return box; },
      },
      history: { load: async () => history, save: async (l) => { savedHistory = l; } },
      ledger: { load: async () => [], save: async (e) => { savedLedger = e; } },
      notifier: { send: async (t) => { sent.push(t); } },
      log: quiet, sleep: async () => {}, now: () => new Date('2026-12-24T15:00:00Z'),
    };
    return { deps, sent, history: () => savedHistory, ledger: () => savedLedger };
  }

  it('adds yesterday, alerts, and stores predictions', async () => {
    const s = setup();
    await runDaily(s.deps, 3);
    expect(s.history().some((l) => l.gameId === 'old1')).toBe(true);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain('Steady Star');
    expect(s.ledger().length).toBeGreaterThan(0);
  });

  it('survives a failing box score and still sends', async () => {
    const s = setup({ failBoxscore: true });
    await runDaily(s.deps, 3);
    expect(s.history().some((l) => l.gameId === 'old1')).toBe(false);
    expect(s.sent).toHaveLength(1);
  });
});

describe('once-a-day guard', () => {
  function guarded(lastSent: string | undefined, force = false) {
    const sent: string[] = [];
    let marked: string | undefined;
    const base = setupDeps();
    const deps: PipelineDeps = {
      ...base,
      notifier: { send: async (t) => { sent.push(t); } },
      sent: { lastSent: async () => lastSent, markSent: async (d) => { marked = d; } },
      force,
    };
    return { deps, sent, marked: () => marked };
  }
  function setupDeps(): PipelineDeps {
    return {
      feed: { getGamesOn: async (d) => (d === '2026-12-24' ? [game] : []), getBoxscore: async () => { throw new HttpStatusError('espn', 500); } },
      history: { load: async () => history, save: async () => {} },
      ledger: { load: async () => [], save: async () => {} },
      notifier: { send: async () => {} }, log: quiet, sleep: async () => {}, now: () => new Date('2026-12-24T15:00:00Z'),
    };
  }

  it('sends once, then skips a second trigger the same day', async () => {
    const first = guarded(undefined);
    await runDaily(first.deps, 3);
    expect(first.sent).toHaveLength(1);
    expect(first.marked()).toBe('2026-12-24');
    const second = guarded('2026-12-24');
    await runDaily(second.deps, 3);
    expect(second.sent).toHaveLength(0);
  });

  it('sends anyway when forced, and on a new day', async () => {
    const forced = guarded('2026-12-24', true);
    await runDaily(forced.deps, 3);
    expect(forced.sent).toHaveLength(1);
    const nextDay = guarded('2026-12-23');
    await runDaily(nextDay.deps, 3);
    expect(nextDay.sent).toHaveLength(1);
  });
});
