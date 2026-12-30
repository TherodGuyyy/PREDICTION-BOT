/** Entry point: wires the real parts together and runs one day. Start with `npm run bot`. */

import path from 'node:path';
import { EspnFeed } from './adapters/espnFeed';
import { EspnInjuryFeed } from './adapters/espnInjuries';
import { loadConfig } from './config';
import { PlayerStatsError } from './errors';
import { JsonHttpClient } from './http';
import { createLogger } from './logger';
import { runDaily } from './pipeline';
import { FileHistoryStore, FileLedgerStore, FileSentMarker } from './store';
import { TelegramNotifier } from './telegram';

async function main(): Promise<void> {
  const log = createLogger('player_bot');
  try {
    const config = loadConfig(process.env);
    const http = new JsonHttpClient({ logger: log });
    await runDaily(
      {
        feed: new EspnFeed(http, log),
        injuries: new EspnInjuryFeed(http, log),
        history: new FileHistoryStore(path.join(config.dataDir, 'history.json')),
        ledger: new FileLedgerStore(path.join(config.dataDir, 'ledger.json')),
        notifier: new TelegramNotifier(config.telegramToken, config.telegramChatId, { logger: log }),
        sent: new FileSentMarker(path.join(config.dataDir, 'last_sent.txt')),
        force: process.env.PLAYER_BOT_FORCE === '1',
        log,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => new Date(),
      },
      config.backfillDays,
    );
  } catch (err) {
    if (err instanceof PlayerStatsError) {
      log.error('run_failed', { error: err.message, kind: err.constructor.name });
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

void main();
