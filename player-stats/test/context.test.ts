import { DEFAULT_ALERT_SETTINGS, formatAlert, selectPicks, STEP_UP_MARK } from '../src/domain/alerts';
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
    const base = selectPicks([{ ...game }], history.filter((l) => l.personId === 2), NOW, { ...DEFAULT_ALERT_SETTINGS, radarMinPpg: 0, radarMinMinutes: 10 }, { defence: new Map() })[0]!;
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


describe('sections: headliners and under the radar', () => {
  function team(id: number, tricode: string, players: Array<{ id: number; ppg: number; min: number; reb?: number }>): PlayerLine[] {
    return players.flatMap((p) => N.map((n) => line({ personId: p.id, n, teamId: id, teamTricode: tricode, name: `${tricode}-${p.id}`, points: p.ppg, minutes: p.min, rebounds: p.reb ?? 4, opponentTricode: 'XXX' })));
  }
  const lakers = team(13, 'LAL', [
    { id: 11, ppg: 28, min: 36, reb: 8 }, { id: 12, ppg: 24, min: 34 }, { id: 13, ppg: 22, min: 33 }, { id: 14, ppg: 21, min: 32 }, { id: 15, ppg: 20, min: 31 },
    { id: 16, ppg: 12, min: 28 }, { id: 17, ppg: 10, min: 25 }, { id: 18, ppg: 15, min: 36 }, { id: 19, ppg: 6, min: 20 },
  ]);
  const hist = lakers;
  const g: ScheduledGame = { ...game, home: { id: 13, tricode: 'LAL' }, away: { id: 2, tricode: 'MIA' } };

  it('caps headliners at 4 and keeps only 8-20 ppg, 22-34 minute players under the radar', () => {
    const picks = selectPicks([g], hist, NOW, undefined, { defence: new Map() });
    const by = (s: string) => picks.filter((p) => p.section === s).map((p) => p.name);
    expect(by('headliner')).toEqual(['LAL-11', 'LAL-12', 'LAL-13', 'LAL-14']); // 5th star is cut, ordered by minutes
    expect(by('radar').sort()).toEqual(['LAL-16', 'LAL-17']);                   // 36 min and 6 ppg players excluded
  });

  it('ranks under-the-radar players by the extra the model sees, and orders sections step-ups, headliners, radar', () => {
    const extra = [...hist, ...team(14, 'BOS', [{ id: 21, ppg: 25, min: 35 }, { id: 22, ppg: 9, min: 26 }, { id: 23, ppg: 14, min: 29 }])];
    const game2: ScheduledGame = { ...g, gameId: 'g2', home: { id: 14, tricode: 'BOS' }, away: { id: 13, tricode: 'LAL' } };
    // a leaky LAL defence lifts both Boston players; the one with the bigger fitted lift ranks first
    const picks = selectPicks([game2], extra, NOW, undefined, { defence: new Map([['LAL', 0.06], ['BOS', 0]]) });
    const radar = picks.filter((p) => p.section === 'radar' && p.teamTricode === 'BOS');
    expect(radar.map((p) => p.name)).toEqual(['BOS-23', 'BOS-22']); // the 14ppg player's rebounds/assists react more to a leaky defence, so he ranks first
    expect(radar[0]!.edge).toBeGreaterThan(radar[1]!.edge);
    const order = { step_up: 0, headliner: 1, radar: 2 } as const;
    const ranks = picks.map((p) => order[p.section]);
    expect(ranks).toEqual([...ranks].sort());
  });

  it('prints section headings and puts a headliner\'s rebounds before points', () => {
    const text = formatAlert(selectPicks([g], hist, NOW, undefined, { defence: new Map() }), '2026-12-30');
    expect(text).toContain('HEADLINERS');
    expect(text).toContain('UNDER THE RADAR');
    const block = text.split('LAL-11')[1]!;
    expect(block.indexOf('rebounds:')).toBeLessThan(block.indexOf('points:'));
  });
});
