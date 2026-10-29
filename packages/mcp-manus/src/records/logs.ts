import { appendFile, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { noop } from 'foxts/noop';
import type { BridgePaths } from '../config/paths';
import { localIsoString, logsDir } from './layout';

export interface Logger {
  info: (message: string) => void,
  error: (message: string) => void
}

const LOG_RETENTION_DAYS = 14;
const DAY_MS = 86_400_000;
const pad2 = (n: number) => String(n).padStart(2, '0');

export function logFileName(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}.log`;
}

/**
 * Run log: one file per local day under `.bridge/logs/` (design D14.1). Writes are fire-and-forget
 * and serialized, so logging never delays or fails a tool call; errors also go to stderr, the only
 * diagnostics channel of a stdio server (design D12).
 */
export function createLogger(paths: BridgePaths, stderr: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): Logger {
  const dir = logsDir(paths);
  let chain: Promise<unknown> = mkdir(dir, { recursive: true, mode: 0o700 });
  const write = (level: 'info' | 'error', message: string) => {
    const now = new Date();
    const line = `${localIsoString(now)} ${level.toUpperCase()} ${message}`;
    if (level === 'error') stderr(`[mcp-manus] ${message}`);
    chain = chain.then(() => appendFile(path.join(dir, logFileName(now)), `${line}\n`, { mode: 0o600 })).catch(noop);
  };
  return { info: (message) => write('info', message), error: (message) => write('error', message) };
}

/** Deletes run logs older than 14 days (design D14.9); the audit log is never touched. */
export async function pruneLogs(paths: BridgePaths, now = new Date()): Promise<string[]> {
  const dir = logsDir(paths);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const cutoff = logFileName(new Date(now.getTime() - LOG_RETENTION_DAYS * DAY_MS));
  const removed: string[] = [];
  for (let i = 0, len = names.length; i < len; i++) {
    if (!names[i].endsWith('.log') || names[i] >= cutoff) continue;
    // eslint-disable-next-line no-await-in-loop -- a handful of files
    await rm(path.join(dir, names[i]), { force: true });
    removed.push(names[i]);
  }
  return removed;
}
