import { randomInt } from 'node:crypto';
import path from 'node:path';
import type { BridgePaths } from '../config/paths';

/** `clientInfo.name` of the MCP client, normalized for titles and directory names (design D12, D14.3). */
export type ClientName = 'claude' | 'codex' | 'cli' | 'other';

const CLAUDE = /claude/i;
const CODEX = /codex/i;

export function normalizeClientName(name: string | undefined): ClientName {
  if (!name) return 'other';
  if (name === 'mcp-manus') return 'cli';
  if (CLAUDE.test(name)) return 'claude';
  if (CODEX.test(name)) return 'codex';
  return 'other';
}

/** Letters and digits of any script stay, everything else becomes `-`, at most 32 characters (design D14.3). */
const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{N}]+/gu;
const EDGE_DASHES = /^-+|-+$/g;
const MAX_SLUG_LENGTH = 32;

export function slugifyTitle(title: string): string {
  const slug = title.replaceAll(NOT_LETTER_OR_DIGIT, '-').replaceAll(EDGE_DASHES, '').slice(0, MAX_SLUG_LENGTH).replaceAll(EDGE_DASHES, '');
  return slug || 'task';
}

const SHORT_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SHORT_ID_LENGTH = 6;

/** Generated before `task.create`, because the working directory must exist before the task does (design D14.3). */
export function newShortId(): string {
  let id = '';
  for (let i = 0; i < SHORT_ID_LENGTH; i++) {
    id += SHORT_ID_ALPHABET[randomInt(SHORT_ID_ALPHABET.length)];
  }
  return id;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Local time, as the user reads the Finder (design D14.3). */
export function monthDirName(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

export function taskDirName(date: Date, client: ClientName, title: string, shortId: string): string {
  return `${monthDirName(date)}-${pad2(date.getDate())}_${pad2(date.getHours())}${pad2(date.getMinutes())}_${client}_${slugifyTitle(title)}_${shortId}`;
}

/** ISO 8601 with the local UTC offset, e.g. `2026-10-29T16:20:00+08:00` (design D14.4). */
export function localIsoString(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${monthDirName(date)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export const TASK_FILES = {
  record: 'task.json',
  rawDir: '.raw',
  rawEvents: path.join('.raw', 'messages.jsonl'),
  report: 'report.md',
  result: 'result.json',
  transcript: 'transcript.md',
  workspace: 'workspace',
  worktree: 'worktree',
  outputs: 'outputs'
} as const;

export function indexFile(paths: BridgePaths): string {
  return path.join(paths.bridgeDir, 'index.jsonl');
}

export function locksDir(paths: BridgePaths): string {
  return path.join(paths.bridgeDir, 'locks');
}

export function auditDir(paths: BridgePaths): string {
  return path.join(paths.bridgeDir, 'audit');
}

export function logsDir(paths: BridgePaths): string {
  return path.join(paths.bridgeDir, 'logs');
}
