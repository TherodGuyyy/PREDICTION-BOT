/**
 * Source probe: "which FREE places can give us NBA player stats, and what does their data look like?"
 *
 * Run by the GitHub Action `player-stats-probe.yml`. It has to run on GitHub's
 * computers (not on a laptop or in the chat) because some sites treat cloud
 * machines differently from home internet, and the bot will run on GitHub too.
 * The result is saved to data/probe-report.json and committed back to the repo.
 *
 * Nothing secret is written to the report: only HTTP status codes and the
 * NAMES of the fields each site returns.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { HttpStatusError, NetworkError, ParseError } from './errors';
import { JsonHttpClient } from './http';
import { createLogger } from './logger';
import { describeShape, Shape } from './shape';

const log = createLogger('probe');

export interface ProbeResult {
  name: string;
  url: string;
  outcome: 'ok' | 'http_error' | 'network_error' | 'bad_json' | 'skipped';
  status?: number;
  detail?: string;
  shape?: Shape;
  /** Small facts pulled out of the answer (for example the distinct status words). Never personal data. */
  sample?: unknown;
}

type Fetcher = (url: string) => Promise<unknown>;

/** Runs one check and turns every kind of failure into a plain result row. Never throws. */
export async function runCheck(
  name: string,
  url: string,
  fetchJson: Fetcher,
  maxDepth = 5,
  extract?: (body: unknown) => unknown,
): Promise<ProbeResult> {
  try {
    const body = await fetchJson(url);
    log.info('probe_ok', { name, url });
    return { name, url, outcome: 'ok', shape: describeShape(body, maxDepth), sample: extract ? extract(body) : undefined };
  } catch (err) {
    if (err instanceof HttpStatusError) {
      log.warn('probe_http_error', { name, url, status: err.status });
      return { name, url, outcome: 'http_error', status: err.status };
    }
    if (err instanceof NetworkError) {
      log.warn('probe_network_error', { name, url });
      return { name, url, outcome: 'network_error', detail: String(err.cause ?? err.message) };
    }
    if (err instanceof ParseError) {
      log.warn('probe_bad_json', { name, url });
      return { name, url, outcome: 'bad_json', detail: err.message };
    }
    throw err; // a bug in the probe itself: do not hide it
  }
}

const CDN = 'https://cdn.nba.com/static/json';
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

/** Headers a normal browser on nba.com would send. The first probe run got 403 without them. */
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Referer: 'https://www.nba.com/',
  Origin: 'https://www.nba.com',
  'Accept-Language': 'en-US,en;q=0.9',
};

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * From ESPN's injury list: which status words and injury types exist, and what an athlete record
 * contains (field names only). No names or health details are kept.
 */
export function injurySample(body: unknown): unknown {
  const statuses = new Set<string>();
  const types = new Set<string>();
  const details = new Set<string>();
  let athleteShape: Shape | undefined;
  let teamKeys: string[] = [];
  for (const team of asArray((body as { injuries?: unknown })?.injuries)) {
    teamKeys = teamKeys.length ? teamKeys : Object.keys(team as object);
    for (const entry of asArray((team as { injuries?: unknown }).injuries)) {
      const e = entry as { status?: unknown; type?: unknown; details?: unknown; athlete?: unknown };
      if (typeof e.status === 'string') {
        statuses.add(e.status);
      }
      if (e.type !== undefined) {
        types.add(JSON.stringify(e.type));
      }
      if (e.details && typeof e.details === 'object') {
        Object.keys(e.details).forEach((k) => details.add(k));
      }
      athleteShape = athleteShape ?? describeShape(e.athlete, 3);
    }
  }
  return {
    statuses: [...statuses].sort(),
    types: [...types].sort().slice(0, 10),
    detailKeys: [...details].sort(),
    teamKeys,
    athleteShape,
  };
}

/** From ESPN's game summary: what one box-score player row looks like (field names only, no people). */
export function summarySample(body: unknown): unknown {
  const root = (body ?? {}) as { boxscore?: { players?: unknown }; header?: unknown };
  const team = asArray(root.boxscore?.players)[0] as { statistics?: unknown } | undefined;
  const block = asArray(team?.statistics)[0] as { keys?: unknown; athletes?: unknown } | undefined;
  const first = asArray(block?.athletes)[0] as { athlete?: unknown; stats?: unknown } | undefined;
  const athletes = asArray(block?.athletes) as Array<Record<string, unknown>>;
  return {
    keys: block?.keys,
    athleteEntryKeys: first && typeof first === 'object' ? Object.keys(first) : [],
    athleteKeys: first?.athlete && typeof first.athlete === 'object' ? Object.keys(first.athlete) : [],
    statsExample: first?.stats,
    starterValues: [...new Set(athletes.map((a) => String(a.starter)))],
    dnpFlagValues: [...new Set(athletes.map((a) => String(a.didNotPlay)))],
    emptyStatsRows: athletes.filter((a) => asArray(a.stats).length === 0).length,
    headerShape: describeShape(root.header, 4),
  };
}

/** From ESPN's per-player game log: the stat column names and where the per-game rows live. */
export function gamelogSample(body: unknown): unknown {
  const b = (body ?? {}) as { labels?: unknown; names?: unknown; seasonTypes?: unknown };
  const first = asArray(b.seasonTypes)[0] as { categories?: unknown } | undefined;
  const category = asArray(first?.categories)[0];
  return {
    topLevelKeys: body && typeof body === 'object' ? Object.keys(body) : [],
    labels: b.labels,
    names: b.names,
    seasonTypesFirst: describeShape(first, 5),
    firstCategoryKeys: category && typeof category === 'object' ? Object.keys(category) : [],
  };
}

/** ESPN dates look like 20261223. */
export function espnDate(daysAgo: number, now: Date = new Date()): string {
  const d = new Date(now.getTime() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

/** First finished game in an ESPN scoreboard answer (shape verified at run time). */
export function firstCompletedEspnEventId(scoreboard: unknown): string | undefined {
  const events = (scoreboard as { events?: unknown })?.events;
  if (!Array.isArray(events)) {
    return undefined;
  }
  for (const event of events) {
    const e = event as { id?: unknown; status?: { type?: { completed?: unknown } } };
    if (e.status?.type?.completed === true && typeof e.id === 'string') {
      return e.id;
    }
  }
  return undefined;
}

/** Picks the most recent finished game id from the NBA CDN schedule (shape verified at run time). */
export function latestFinishedGameId(schedule: unknown): string | undefined {
  const dates = (schedule as { leagueSchedule?: { gameDates?: unknown } })?.leagueSchedule?.gameDates;
  if (!Array.isArray(dates)) {
    return undefined;
  }
  let found: string | undefined;
  for (const day of dates) {
    const games = (day as { games?: unknown })?.games;
    if (!Array.isArray(games)) {
      continue;
    }
    for (const game of games) {
      const g = game as { gameId?: unknown; gameStatus?: unknown };
      if (g.gameStatus === 3 && typeof g.gameId === 'string') {
        found = g.gameId; // dates are in order, so the last one wins
      }
    }
  }
  return found;
}

async function main(): Promise<void> {
  const client = new JsonHttpClient({}, { maxRetries: 1, baseDelayMs: 500, timeoutMs: 20_000 });
  const fetchJson: Fetcher = (url) => client.getJson(url);
  const results: ProbeResult[] = [];

  // 1. NBA's own public data files (no key). Plain requests got 403, so use browser headers.
  const cdn = new JsonHttpClient({}, { maxRetries: 1, baseDelayMs: 500, timeoutMs: 20_000, headers: BROWSER_HEADERS });
  const cdnFetch: Fetcher = (url) => cdn.getJson(url);
  let scheduleBody: unknown;
  results.push(await runCheck('nba_cdn_schedule_browser_headers', `${CDN}/staticData/scheduleLeagueV2.json`, async (url) => {
    scheduleBody = await cdnFetch(url);
    return scheduleBody;
  }, 4));
  results.push(await runCheck('nba_cdn_scoreboard_browser_headers', `${CDN}/liveData/scoreboard/todaysScoreboard_00.json`, cdnFetch, 4));
  const gameId = scheduleBody ? latestFinishedGameId(scheduleBody) : undefined;
  if (gameId) {
    results.push(await runCheck('nba_cdn_boxscore_browser_headers', `${CDN}/liveData/boxscore/boxscore_${gameId}.json`, cdnFetch, 6));
  } else {
    results.push({ name: 'nba_cdn_boxscore_browser_headers', url: `${CDN}/liveData/boxscore/boxscore_<gameId>.json`, outcome: 'skipped', detail: 'no finished game found in the schedule' });
  }

  // 2. ESPN's public site API (worked in the first run): box scores, per-player game logs, injuries.
  let yesterdayBody: unknown;
  results.push(await runCheck('espn_scoreboard_yesterday', `${ESPN}/scoreboard?dates=${espnDate(1)}`, async (url) => {
    yesterdayBody = await fetchJson(url);
    return yesterdayBody;
  }, 4));
  const eventId = yesterdayBody ? firstCompletedEspnEventId(yesterdayBody) : undefined;
  if (eventId) {
    results.push(await runCheck('espn_game_summary', `${ESPN}/summary?event=${eventId}`, fetchJson, 7, summarySample));
  } else {
    results.push({ name: 'espn_game_summary', url: `${ESPN}/summary?event=<id>`, outcome: 'skipped', detail: 'no finished game yesterday' });
  }
  results.push(await runCheck('espn_injuries', `${ESPN}/injuries`, fetchJson, 5, injurySample));
  results.push(await runCheck('espn_athlete_gamelog', 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/3112335/gamelog', fetchJson, 3, gamelogSample));
  results.push(await runCheck('nba_stats_leaguegamelog', 'https://stats.nba.com/stats/leaguegamelog?Counter=0&DateFrom=&DateTo=&Direction=DESC&LeagueID=00&PlayerOrTeam=P&Season=2026-27&SeasonType=Regular+Season&Sorter=DATE', fetchJson, 3));

  // 3. balldontlie: which parts does OUR free key allow? (key comes from the environment only)
  const key = process.env.BALLDONTLIE_API_KEY;
  if (key) {
    const bdl = new JsonHttpClient({}, { maxRetries: 1, baseDelayMs: 500, timeoutMs: 20_000, headers: { Authorization: key } });
    const bdlFetch: Fetcher = (url) => bdl.getJson(url);
    results.push(await runCheck('balldontlie_players', 'https://api.balldontlie.io/v1/players?per_page=1', bdlFetch, 3));
    results.push(await runCheck('balldontlie_stats', 'https://api.balldontlie.io/v1/stats?per_page=1', bdlFetch, 4));
  } else {
    results.push({ name: 'balldontlie', url: 'https://api.balldontlie.io', outcome: 'skipped', detail: 'BALLDONTLIE_API_KEY not set' });
  }

  const report = { generatedAt: new Date().toISOString(), results };
  const outPath = process.env.PROBE_OUT ?? 'data/probe-report.json';
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  log.info('probe_report_written', { outPath, checks: results.length, ok: results.filter((r) => r.outcome === 'ok').length });
}

if (require.main === module) {
  main().catch((err: unknown) => {
    log.error('probe_crashed', { error: err });
    process.exitCode = 1;
  });
}
