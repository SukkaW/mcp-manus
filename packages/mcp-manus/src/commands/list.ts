/* eslint-disable no-console -- CLI output */
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { resolvePaths } from '../config/paths';
import { listTasks } from '../records/task-record';
import type { ListedTask } from '../records/task-record';

const DURATION = /^(\d+)([dh])$/;

/** `7d` or `12h` to milliseconds; undefined for anything else. */
export function parseDuration(text: string): number | undefined {
  const match = DURATION.exec(text);
  if (!match) return undefined;
  return Number(match[1]) * (match[2] === 'd' ? 86_400_000 : 3_600_000);
}

export interface ListFilter {
  status?: string,
  sinceMs?: number,
  now?: Date
}

export function filterTasks(tasks: readonly ListedTask[], filter: ListFilter): ListedTask[] {
  const cutoff = filter.sinceMs === undefined ? undefined : new Date((filter.now ?? new Date()).getTime() - filter.sinceMs);
  const kept: ListedTask[] = [];
  for (let i = 0, len = tasks.length; i < len; i++) {
    const { record } = tasks[i];
    if (filter.status !== undefined && record.status !== filter.status) continue;
    if (cutoff !== undefined && new Date(record.created_at) < cutoff) continue;
    kept.push(tasks[i]);
  }
  return kept;
}

const TITLE_WIDTH = 40;

export function formatTaskRows(root: string, tasks: readonly ListedTask[]): string {
  const rows = [['created', 'client', 'status', 'profile', 'credits', 'title', 'task_id', 'directory']];
  for (let i = 0, len = tasks.length; i < len; i++) {
    const { dir, record } = tasks[i];
    const title = record.title.length > TITLE_WIDTH ? `${record.title.slice(0, TITLE_WIDTH - 1)}…` : record.title;
    rows.push([record.created_at.slice(0, 16), record.client.name, record.status, record.agent_profile.actual ?? record.agent_profile.requested, record.credits === null ? '-' : String(record.credits), title, record.task_id ?? '-', path.relative(root, dir)]);
  }
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

/** `mcp-manus list [--status <s>] [--since <Nd|Nh>]` (design D14.9). */
export async function runList(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { status: { type: 'string' }, since: { type: 'string' } } });
  const sinceMs = values.since === undefined ? undefined : parseDuration(values.since);
  if (sinceMs === undefined && values.since !== undefined) {
    console.error(`--since takes a number of days or hours, such as 7d or 12h, got "${values.since}".`);
    return 1;
  }
  const paths = resolvePaths(env);
  const tasks = filterTasks(await listTasks(paths), { status: values.status, sinceMs });
  if (tasks.length === 0) {
    console.log('No tasks match.');
    return 0;
  }
  console.log(formatTaskRows(paths.root, tasks));
  return 0;
}
