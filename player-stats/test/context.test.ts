import { formatAlert, selectPicks, STEP_UP_MARK } from '../src/domain/alerts';
import { absenceByTeam, defenceByTeam } from '../src/domain/context';
import { contextFactor, minutesBoost, tierOf, MAX_FACTOR } from '../src/domain/effects';
import { entriesFromPicks, stepUpScore } from '../src/domain/ledger';
import { InjuredPlayer, PlayerLine, ScheduledGame } from '../src/domain/types';
import { parseInjuries } from '../src/adapters/espnInjuries';
import { ParseError, HttpStatusError } from '../src/errors';
import { buildContext, PipelineDeps } from '../src/pipeline';

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function line(p: Partial<PlayerLine> & { personId: number; n: number }): PlayerLine {
  const day = String(10 + p.n).padStart(2, '0');
  return {
    gameId: `g${p.n}`, startUtc: `2026-12-${day}T00:00:00Z`, name: `P${p.personId}`, teamId: 13, teamTricode: 'LAL', opponentTricode: 'BOS',
    isHome: true, started: true, minutes: 30, points: 10, rebounds: 4, assists: 3, steals: 1, blocks: 0, threes: 1, turnovers: 2, fouls: 2, ...p,
  };
}
const N = [1, 2, 3, 4, 5, 6, 7, 8];
const star = N.map((n) => line({ personId: 1, n, name: 'Big Star', points: 26, minutes: 35 }));
const bench = N.map((n) => line({ personId: 2, n, name: 'Bench Guy', points: 6, minutes: 21, started: false }));
const history = [...star, ...bench];
const game: ScheduledGame = { gameId: 'today', kind: 'regular', status: 'scheduled', startUtc: '2026-12-30T01:00:00Z', home: { id: 13, tricode: 'LAL' }, away: { id: 2, tricode: 'MIA' } };
const NOW = '2026-12-20T12:00:00Z';
const out: InjuredPlayer[] = [{ personId: 1, name: 'Big Star', status: 'out' }];

describe('effects', () => {
  it('tiers and bigger lifts for role players', () => {
    expect([tierOf(5), tierOf(12), tierOf(24)]).toEqual(['role', 'mid', 'star']);
    expect(contextFactor('points', 'role', 20, 0)).toBeGreaterThan(contextFactor('points', 'star', 20, 0));
    expect(contextFactor('points', 'role', 0, 0)).toBe(1);
    expect(contextFactor('steals', 'role', 30, 0.1)).toBe(1);
    expect(contextFactor('points', 'role', 500, 1)).toBe(MAX_FACTOR);
    expect(contextFactor('points', 'mid', 0, 0.05)).toBeGreaterThan(1);
    expect(contextFactor('points', 'mid', 0, -0.05)).toBeLessThan(1);
    expect(minutesBoost('role', 20)).toBeGreaterThan(minutesBoost('star', 20));
  });
});

describe('context building', () => {
  it('counts missing regulars, halves day-to-day, ignores long-gone and thin-history players', () => {
    const map = absenceByTeam([...out, { personId: 2, name: 'Bench Guy', status: 'day_to_day' }, { personId: 99, name: 'Unknown', status: 'out' }], history, NOW);
    const info = map.get(13)!;
    expect(info.absent.map((p) => p.name).sort()).toEqual(['Bench Guy', 'Big Star']);
    expect(info.load).toBeCloseTo(26 + 0.5 * 6);
    expect(absenceByTeam(out, history, '2027-03-01T00:00:00Z').size).toBe(0); // gone for months
  });

  it('measures how leaky a defence has been relative to the league', () => {
    const lakers = N.map((n) => line({ personId: 10, n, teamTricode: 'LAL', opponentTricode: 'BOS', points: 100 }));
    const celtics = N.map((n) => line({ personId: 11, n, teamTricode: 'BOS', opponentTricode: 'LAL', points: 120 }));
    const defence = defenceByTeam([...lakers, ...celtics]);
    expect(defence.get('LAL')).toBeGreaterThan(0); // Lakers allowed Celtics' 120
    expect(defence.get('BOS')).toBeLessThan(0);
    expect(defenceByTeam([]).size).toBe(0);
  });
});

describe('injuries feed parsing', () => {
  it('reads Out and Day-To-Day, skips other statuses, rejects a changed format', () => {
    const body = { injuries: [{ id: '13', injuries: [
      { status: 'Out', athlete: { id: '1', displayName: 'A' } },
      { status: 'Day-To-Day', athlete: { id: '2', displayName: 'B' } },
      { status: 'Suspension', athlete: { id: '3', displayName: 'C' } },
      { status: 'Out', athlete: { id: 'x' } },
    ] }] };
    expect(parseInjuries(body)).toEqual([{ personId: 1, name: 'A', status: 'out' }, { personId: 2, name: 'B', status: 'day_to_day' }]);
    expect(() => parseInjuries({})).toThrow(ParseError);
  });
});

describe('step-up alerts', () => {
  const context = () => ({ absence: absenceByTeam(out, history, NOW), injured: new Map([[1, 'out' as const]]), defence: new Map([['MIA', 0.05]]) });

  it('flags the bench player, drops the injured star, boosts the projection', () => {
    const plain = selectPicks([game], history, NOW, undefined, { defence: new Map() });
    const withContext = selectPicks([game], history, NOW, undefined, context());
    expect(plain.some((p) => p.name === 'Bench Guy')).toBe(false); // 21 min is below the normal bar
    const guy = withContext.find((p) => p.name === 'Bench Guy')!;
    expect(guy.stepUpFor.map((s) => s.name)).toEqual(['Big Star']);
    expect(withContext.some((p) => p.name === 'Big Star')).toBe(false);
    expect(withContext[0]!.name).toBe('Bench Guy'); // step-ups come first
    const base = selectPicks([{ ...game }], history.filter((l) => l.personId === 2), NOW, { ...{ minProjectedMinutes: 10, maxPlayers: 12, activeWithinDays: 10, minStepUpMinutes: 10, starOutPpg: 15, minStepUpLoad: 15 } }, { defence: new Map() })[0]!;
    const baseMean = base.stats.find((s) => s.stat === 'points')!.mean;
    expect(guy.stats.find((s) => s.stat === 'points')!.mean).toBeGreaterThan(baseMean * 1.1);
    expect(guy.minutes).toBeGreaterThan(base.minutes);
  });

  it('puts the star in the first line of the message and in the legend', () => {
    const text = formatAlert(selectPicks([game], history, NOW, undefined, context()), '2026-12-30');
    expect(text.split('\n')[0]).toBe(`${STEP_UP_MARK} STEP-UP ALERT: 1 bench player getting extra minutes (Big Star out)`);
    expect(text).toContain(`${STEP_UP_MARK} Bench Guy (LAL vs MIA)`);
    expect(text).toContain('Big Star out (26 ppg)');
    expect(text).toContain('weak defence ahead');
  });

  it('has no star marker when nobody is out', () => {
    const text = formatAlert(selectPicks([game], history, NOW, undefined, { defence: new Map() }), '2026-12-30');
    expect(text).not.toContain(STEP_UP_MARK);
  });

  it('tags ledger rows so step-ups can be graded separately', () => {
    const entries = entriesFromPicks(selectPicks([game], history, NOW, undefined, context()), '2026-12-30');
    const rows = entries.filter((e) => e.name === 'Bench Guy');
    expect(rows.every((e) => e.stepUp === true && (e.absentLoad ?? 0) > 20)).toBe(true);
    expect(stepUpScore(rows)).toBeNull(); // not graded yet
    const graded = Array.from({ length: 20 }, (_, i) => ({ ...rows[0]!, outcome: i % 2 === 0, actual: 5 }));
    expect(stepUpScore(graded)!.happened).toBeCloseTo(0.5);
  });
});

describe('buildContext', () => {
  const deps = (injuries?: PipelineDeps['injuries']): PipelineDeps => ({
    feed: { getGamesOn: async () => [], getBoxscore: async () => { throw new Error('unused'); } },
    injuries,
    history: { load: async () => [], save: async () => {} }, ledger: { load: async () => [], save: async () => {} },
    notifier: { send: async () => {} }, log: quiet, sleep: async () => {}, now: () => new Date(NOW),
  });

  it('adds absences when the feed works', async () => {
    const ctx = await buildContext(deps({ getInjured: async () => out }), history, NOW);
    expect(ctx.absence?.get(13)?.load).toBeCloseTo(26);
  });

  it('still returns defence-only context when the injury feed fails', async () => {
    const ctx = await buildContext(deps({ getInjured: async () => { throw new HttpStatusError('espn', 500); } }), history, NOW);
    expect(ctx.absence).toBeUndefined();
    expect(ctx.defence).toBeDefined();
  });
});
