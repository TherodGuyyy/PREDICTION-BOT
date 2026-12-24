import { HttpStatusError, NetworkError, ParseError } from '../src/errors';
import { espnDate, firstCompletedEspnEventId, gamelogSample, injurySample, latestFinishedGameId, runCheck } from '../src/probe';
import { describeShape } from '../src/shape';

describe('describeShape', () => {
  it('maps objects, arrays and primitives without keeping the data', () => {
    const shape = describeShape({ id: '0022600321', score: 101, players: [{ name: 'A', mins: 'PT28M00.00S' }, { name: 'B' }], note: null });
    expect(shape).toEqual({
      id: 'string',
      score: 'number',
      players: { 'array(2) of': { name: 'string', mins: 'string' } },
      note: 'null',
    });
  });

  it('stops at the depth limit and reports empty arrays', () => {
    expect(describeShape({ a: { b: { c: 1 } } }, 2)).toEqual({ a: { b: 'object' } });
    expect(describeShape([])).toBe('array(0)');
  });
});

describe('runCheck', () => {
  it('returns a shape on success', async () => {
    const r = await runCheck('x', 'https://e.test', async () => ({ ok: true }));
    expect(r).toMatchObject({ outcome: 'ok', shape: { ok: 'boolean' } });
  });

  it('turns each specific failure into its own row instead of crashing', async () => {
    const status = await runCheck('x', 'u', async () => { throw new HttpStatusError('u', 403); });
    expect(status).toMatchObject({ outcome: 'http_error', status: 403 });
    const net = await runCheck('x', 'u', async () => { throw new NetworkError('u', { cause: new Error('boom') }); });
    expect(net).toMatchObject({ outcome: 'network_error', detail: 'Error: boom' });
    const bad = await runCheck('x', 'u', async () => { throw new ParseError('not json'); });
    expect(bad).toMatchObject({ outcome: 'bad_json' });
  });

  it('does not hide a genuine bug', async () => {
    await expect(runCheck('x', 'u', async () => { throw new RangeError('bug'); })).rejects.toThrow(RangeError);
  });
});

describe('latestFinishedGameId', () => {
  it('returns the last finished game in date order', () => {
    const schedule = {
      leagueSchedule: {
        gameDates: [
          { games: [{ gameId: '001', gameStatus: 3 }, { gameId: '002', gameStatus: 3 }] },
          { games: [{ gameId: '003', gameStatus: 3 }, { gameId: '004', gameStatus: 1 }] },
        ],
      },
    };
    expect(latestFinishedGameId(schedule)).toBe('003');
  });

  it('returns undefined for an unexpected shape', () => {
    expect(latestFinishedGameId({})).toBeUndefined();
    expect(latestFinishedGameId(null)).toBeUndefined();
  });
});

describe('ESPN helpers', () => {
  it('formats dates the way ESPN expects', () => {
    expect(espnDate(1, new Date('2026-12-24T02:00:00Z'))).toBe('20261223');
    expect(espnDate(0, new Date('2026-01-05T23:59:00Z'))).toBe('20260105');
  });

  it('picks the first finished event and ignores the rest', () => {
    const board = {
      events: [
        { id: '1', status: { type: { completed: false } } },
        { id: '2', status: { type: { completed: true } } },
        { id: '3', status: { type: { completed: true } } },
      ],
    };
    expect(firstCompletedEspnEventId(board)).toBe('2');
    expect(firstCompletedEspnEventId({ events: [] })).toBeUndefined();
    expect(firstCompletedEspnEventId(undefined)).toBeUndefined();
  });
});

describe('samples that keep structure but no personal data', () => {
  it('lists distinct injury status words and athlete field names only', () => {
    const body = {
      injuries: [
        { id: '1', displayName: 'Team A', injuries: [
          { status: 'Out', type: { name: 'x' }, details: { returnDate: '2026-12-30' }, athlete: { id: '9', displayName: 'Secret Name' } },
          { status: 'Day-To-Day', athlete: { id: '10' } },
        ] },
        { id: '2', displayName: 'Team B', injuries: [{ status: 'Out', athlete: { id: '11' } }] },
      ],
    };
    const sample = injurySample(body) as { statuses: string[]; detailKeys: string[]; athleteShape: unknown };
    expect(sample.statuses).toEqual(['Day-To-Day', 'Out']);
    expect(sample.detailKeys).toEqual(['returnDate']);
    expect(JSON.stringify(sample)).not.toContain('Secret Name');
    expect(sample.athleteShape).toEqual({ id: 'string', displayName: 'string' });
  });

  it('reports game log column names and survives an odd answer', () => {
    const sample = gamelogSample({ labels: ['MIN', 'PTS'], names: ['minutes', 'points'], seasonTypes: [{ displayName: 'Regular Season', categories: [{ events: [{ eventId: '1', stats: ['30', '20'] }] }] }] }) as { labels: string[]; firstCategoryKeys: string[] };
    expect(sample.labels).toEqual(['MIN', 'PTS']);
    expect(sample.firstCategoryKeys).toEqual(['events']);
    expect(() => gamelogSample(null)).not.toThrow();
    expect(() => injurySample(undefined)).not.toThrow();
  });
});
