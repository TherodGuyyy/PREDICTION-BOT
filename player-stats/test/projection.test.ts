import { probAtLeast } from '../src/domain/distribution';
import { DEFAULT_SETTINGS, project, Projection } from '../src/domain/projection';
import { PlayerLine } from '../src/domain/types';

function game(daysAgo: number, overrides: Partial<PlayerLine> = {}): PlayerLine {
  const day = String(28 - daysAgo).padStart(2, '0');
  return {
    gameId: `g${daysAgo}`,
    startUtc: `2026-11-${day}T00:00:00Z`,
    personId: 1,
    name: 'Test Player',
    teamId: 10,
    teamTricode: 'AAA',
    opponentTricode: 'BBB',
    isHome: true,
    started: true,
    minutes: 30,
    points: 18,
    rebounds: 6,
    assists: 5,
    steals: 1,
    blocks: 1,
    threes: 2,
    turnovers: 2,
    fouls: 2,
    ...overrides,
  };
}

function asProjection(result: Projection | 'not_enough_games'): Projection {
  if (result === 'not_enough_games') {
    throw new Error('expected a projection');
  }
  return result;
}

describe('project', () => {
  const steady = Array.from({ length: 20 }, (_, i) => game(i));

  it('refuses to project with too few real games', () => {
    expect(project(steady.slice(0, 4), 'points')).toBe('not_enough_games');
  });

  it('ignores games where the player barely played', () => {
    const withShortGames = [...steady.slice(0, 4), game(10, { minutes: 3 }), game(11, { minutes: 0 })];
    expect(project(withShortGames, 'points')).toBe('not_enough_games');
  });

  it('projects close to a steady scorer\'s actual average', () => {
    const p = asProjection(project(steady, 'points'));
    expect(p.minutes).toBeCloseTo(30, 6);
    expect(p.dist.mean).toBeGreaterThan(17);
    expect(p.dist.mean).toBeLessThan(19);
    expect(p.recentAverage).toBeCloseTo(18, 6);
  });

  it('weights recent games more than old ones', () => {
    const hotNow = [
      ...Array.from({ length: 5 }, (_, i) => game(i, { points: 30 })),
      ...Array.from({ length: 15 }, (_, i) => game(i + 5, { points: 12 })),
    ];
    const p = asProjection(project(hotNow, 'points'));
    const plainAverage = (5 * 30 + 15 * 12) / 20; // 16.5
    expect(p.recentAverage).toBeGreaterThan(plainAverage + 3);
  });

  it('is order-independent: it sorts games by date itself', () => {
    const shuffled = [...steady].reverse();
    const a = asProjection(project(steady, 'points'));
    const b = asProjection(project(shuffled, 'points'));
    expect(b.dist.mean).toBeCloseTo(a.dist.mean, 9);
  });

  it('trusts a small sample less than a big one', () => {
    const fewHot = Array.from({ length: 5 }, (_, i) => game(i, { points: 40 }));
    const manyHot = Array.from({ length: 40 }, (_, i) => game(i, { points: 40, startUtc: `2026-10-${String(30 - (i % 30)).padStart(2, '0')}T00:00:00Z` }));
    const few = asProjection(project(fewHot, 'points'));
    const many = asProjection(project(manyHot, 'points'));
    expect(few.dist.mean).toBeLessThan(many.dist.mean);
    expect(few.dist.mean).toBeLessThan(40);
  });

  it('applies the opponent factor and a minutes override', () => {
    const base = asProjection(project(steady, 'points'));
    const boosted = asProjection(project(steady, 'points', { opponentFactor: 1.1 }));
    expect(boosted.dist.mean).toBeCloseTo(base.dist.mean * 1.1, 6);
    const moreMinutes = asProjection(project(steady, 'points', { minutesOverride: 36 }));
    expect(moreMinutes.dist.mean).toBeCloseTo(base.dist.mean * 1.2, 6);
  });

  it('gives a streaky player a wider spread than a steady one', () => {
    const streaky = steady.map((g, i) => ({ ...g, points: i % 2 === 0 ? 30 : 6 }));
    const a = asProjection(project(steady, 'points'));
    const b = asProjection(project(streaky, 'points'));
    expect(b.dist.r).toBeLessThan(a.dist.r);
    // so reaching a high mark is more likely for the streaky player with the same average
    expect(probAtLeast(b.dist, 30)).toBeGreaterThan(probAtLeast(a.dist, 30));
  });

  it('projects realistic numbers for every stat', () => {
    for (const stat of ['points', 'rebounds', 'assists', 'steals', 'blocks', 'threes', 'turnovers'] as const) {
      const p = asProjection(project(steady, stat));
      expect(p.dist.mean).toBeGreaterThan(0);
      expect(p.dist.r).toBeGreaterThanOrEqual(1);
      expect(p.dist.r).toBeLessThanOrEqual(DEFAULT_SETTINGS.maxDispersion);
    }
  });
});
