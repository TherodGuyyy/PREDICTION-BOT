import { parseBoxscore, parseScoreboard } from '../src/adapters/espnParse';
import { EspnFeed, toEspnDate } from '../src/adapters/espnFeed';
import { ParseError } from '../src/errors';
import { summarySample } from '../src/probe';

const KEYS = [
  'minutes',
  'threePointFieldGoalsMade-threePointFieldGoalsAttempted',
  'rebounds',
  'assists',
  'blocks',
  'steals',
  'fouls',
  'turnovers',
  'points',
];

function entry(id: number, name: string, starter: boolean, stats: string[], extra: object = {}) {
  return { athlete: { id: String(id), displayName: name }, starter, stats, ...extra };
}

const competitors = [
  { homeAway: 'home', score: '110', team: { id: '13', abbreviation: 'LAL' } },
  { homeAway: 'away', score: '104', team: { id: '2', abbreviation: 'BOS' } },
];

function summary() {
  return {
    header: { id: '401', competitions: [{ date: '2026-12-23T03:00Z', status: { type: { completed: true } }, competitors }] },
    boxscore: {
      players: [
        {
          team: { id: '13' },
          statistics: [
            {
              keys: KEYS,
              athletes: [
                entry(1, 'Home Star', true, ['36', '4-9', '8', '7', '1', '2', '3', '4', '31']),
                entry(2, 'Bench Guy', false, ['0', '0-0', '0', '0', '0', '0', '0', '0', '0'], { didNotPlay: true }),
                entry(3, 'Broken Row', false, []),
              ],
            },
          ],
        },
        {
          team: { id: '2' },
          statistics: [{ keys: KEYS, athletes: [entry(4, 'Away Guard', true, ['30', '2-5', '3', '9', '0', '1', '2', '2', '18'])] }],
        },
      ],
    },
  };
}

describe('parseBoxscore', () => {
  it('maps players to clean lines with home/away and opponent', () => {
    const { boxscore, skippedPlayers } = parseBoxscore(summary());
    expect(boxscore.status).toBe('final');
    expect(boxscore.home).toMatchObject({ tricode: 'LAL', score: 110 });
    expect(boxscore.lines).toHaveLength(2);
    const star = boxscore.lines[0];
    expect(star).toMatchObject({
      personId: 1, name: 'Home Star', teamTricode: 'LAL', opponentTricode: 'BOS', isHome: true, started: true,
      minutes: 36, points: 31, rebounds: 8, assists: 7, threes: 4, blocks: 1, steals: 2, fouls: 3, turnovers: 4,
    });
    expect(boxscore.lines[1]).toMatchObject({ teamTricode: 'BOS', isHome: false, opponentTricode: 'LAL' });
    expect(skippedPlayers).toBe(2);
  });

  it('fails loudly when a needed column disappears', () => {
    const body = summary();
    body.boxscore.players[0]!.statistics[0]!.keys = KEYS.filter((k) => k !== 'points');
    expect(() => parseBoxscore(body)).toThrow(ParseError);
  });

  it('fails loudly when the header is missing', () => {
    expect(() => parseBoxscore({ boxscore: {} })).toThrow(ParseError);
  });
});

describe('parseScoreboard', () => {
  it('reads games and counts odd ones', () => {
    const body = {
      events: [
        { id: '401', date: '2026-12-23T03:00Z', season: { type: 2 }, status: { type: { completed: true } }, competitions: [{ competitors }] },
        { id: '402', date: '2026-12-23T03:00Z', status: { type: { state: 'pre' } }, competitions: [{ competitors: [] }] },
      ],
    };
    const { games, skipped } = parseScoreboard(body);
    expect(games).toEqual([
      { gameId: '401', kind: 'regular', status: 'final', startUtc: '2026-12-23T03:00Z', home: { id: 13, tricode: 'LAL' }, away: { id: 2, tricode: 'BOS' } },
    ]);
    expect(skipped).toBe(1);
  });

  it('rejects a body without events', () => {
    expect(() => parseScoreboard({})).toThrow(ParseError);
  });
});

describe('EspnFeed', () => {
  it('asks ESPN for the right dates and games', async () => {
    const urls: string[] = [];
    const http = { getJson: async (u: string) => { urls.push(u); return u.includes('scoreboard') ? { events: [] } : summary(); } };
    const feed = new EspnFeed(http);
    await feed.getGamesOn('2026-12-23');
    const box = await feed.getBoxscore('401');
    expect(urls[0]).toContain('scoreboard?dates=20261223');
    expect(urls[1]).toContain('summary?event=401');
    expect(box.lines).toHaveLength(2);
    expect(toEspnDate('2026-01-05')).toBe('20260105');
  });
});

describe('summarySample', () => {
  it('records field names but no player names', () => {
    const sample = JSON.stringify(summarySample(summary()));
    expect(sample).toContain('athleteEntryKeys');
    expect(sample).not.toContain('Home Star');
  });
});
