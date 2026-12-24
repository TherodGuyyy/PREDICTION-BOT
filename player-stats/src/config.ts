/** Reads settings from environment variables only. Missing secrets stop the run with a clear message. */

import { ConfigError } from './errors';

export interface AppConfig {
  telegramToken: string;
  telegramChatId: string;
  dataDir: string;
  backfillDays: number;
}

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const missing = ['PLAYER_BOT_TELEGRAM_TOKEN', 'PLAYER_BOT_TELEGRAM_CHAT_ID'].filter((k) => !env[k]);
  if (missing.length > 0) {
    throw new ConfigError(`Missing environment variables: ${missing.join(', ')}`);
  }
  const backfill = Number(env.PLAYER_BOT_BACKFILL_DAYS ?? '21');
  return {
    telegramToken: env.PLAYER_BOT_TELEGRAM_TOKEN as string,
    telegramChatId: env.PLAYER_BOT_TELEGRAM_CHAT_ID as string,
    dataDir: env.PLAYER_BOT_DATA_DIR ?? 'data',
    backfillDays: Number.isFinite(backfill) && backfill > 0 ? Math.min(Math.floor(backfill), 60) : 21,
  };
}
