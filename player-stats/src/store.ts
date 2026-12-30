/** Saves and loads JSON files. The only file in the bot that touches the disk. */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { HistoryStore, PlayerLine } from './domain/types';
import { LedgerEntry } from './domain/ledger';
import { ParseError } from './errors';

export interface LedgerStore {
  load(): Promise<LedgerEntry[]>;
  save(entries: readonly LedgerEntry[]): Promise<void>;
}

async function readJsonArray<T>(file: string): Promise<T[]> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return []; // first run: nothing saved yet
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ParseError(`${file} is not valid JSON`, { cause: err });
  }
  if (!Array.isArray(parsed)) {
    throw new ParseError(`${file} should hold a list`);
  }
  return parsed as T[];
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
  await fs.rename(tmp, file); // swap in one step so a crash never leaves a half-written file
}

export class FileHistoryStore implements HistoryStore {
  constructor(private readonly file: string) {}
  load(): Promise<PlayerLine[]> {
    return readJsonArray<PlayerLine>(this.file);
  }
  save(lines: readonly PlayerLine[]): Promise<void> {
    return writeJson(this.file, lines);
  }
}

export class FileLedgerStore implements LedgerStore {
  constructor(private readonly file: string) {}
  load(): Promise<LedgerEntry[]> {
    return readJsonArray<LedgerEntry>(this.file);
  }
  save(entries: readonly LedgerEntry[]): Promise<void> {
    return writeJson(this.file, entries);
  }
}

/** Remembers the last day an alert was sent, so several scheduled triggers never send twice. */
export interface SentMarker {
  lastSent(): Promise<string | undefined>;
  markSent(date: string): Promise<void>;
}

export class FileSentMarker implements SentMarker {
  constructor(private readonly file: string) {}
  async lastSent(): Promise<string | undefined> {
    try {
      return (await fs.readFile(this.file, 'utf8')).trim() || undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
  }
  async markSent(date: string): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, `${date}\n`, 'utf8');
  }
}
