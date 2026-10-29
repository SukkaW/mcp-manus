/* eslint-disable no-console -- CLI output */
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { mkdir, rename, stat } from 'node:fs/promises';
import { removeWorktree } from '../bridge/worktree';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { defaultExecFile } from '../credentials/exec';
import type { ExecFile } from '../credentials/exec';
import { describeError } from '../errors';
import { TASK_FILES } from '../records/layout';
import { directorySize, formatBytes } from '../records/size';
import { listTasks } from '../records/task-record';
import type { ListedTask } from '../records/task-record';
import { parseDuration } from './list';

const FINISHED = new Set(['completed', 'failed', 'stopped', 'create_failed']);

export interface CleanOptions {
  olderThanMs: number,
  /** Without it the candidates are only listed (design D14.9). */
  yes: boolean,
  /** Where task directories go; `~/.Trash` by default. */
  trashDir?: string,
  now?: Date,
  execFile?: ExecFile
}

export interface CleanCandidate {
  task: ListedTask,
  bytes: number,
  outcome: 'listed' | 'trashed' | 'skipped' | 'failed',
  detail: string
}

const lastActivity = (task: ListedTask): Date => new Date(task.record.last_synced_at ?? task.record.created_at);

/** Never overwrites in the trash: `name`, then `name 2`, `name 3`. */
async function trashTarget(trashDir: string, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = path.join(trashDir, n === 1 ? name : `${name} ${n}`);
    try {
      // eslint-disable-next-line no-await-in-loop -- probes names in order
      await stat(candidate);
    } catch {
      return candidate;
    }
  }
}

/** Finished tasks older than the cutoff; caller-supplied working directories are never touched. */
export async function cleanTasks(paths: BridgePaths, options: CleanOptions): Promise<CleanCandidate[]> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - options.olderThanMs);
  const trashDir = options.trashDir ?? path.join(homedir(), '.Trash');
  const tasks = (await listTasks(paths)).filter((task) => FINISHED.has(task.record.status) && lastActivity(task) < cutoff);
  const candidates: CleanCandidate[] = [];
  for (let i = 0, len = tasks.length; i < len; i++) {
    const task = tasks[i];
    // eslint-disable-next-line no-await-in-loop -- sequential, each may run git
    const bytes = await directorySize(task.dir);
    if (!options.yes) {
      candidates.push({ task, bytes, outcome: 'listed', detail: '' });
      continue;
    }
    try {
      if (task.record.worktree) {
        // eslint-disable-next-line no-await-in-loop -- see above
        const removal = await removeWorktree(task.record.worktree.repo, path.join(task.dir, TASK_FILES.worktree), options.execFile ?? defaultExecFile);
        if (removal === 'dirty') {
          candidates.push({ task, bytes, outcome: 'skipped', detail: `worktree has uncommitted changes (${task.record.worktree.repo}, branch ${task.record.worktree.branch})` });
          continue;
        }
      }
      // eslint-disable-next-line no-await-in-loop -- see above
      await mkdir(trashDir, { recursive: true });
      // eslint-disable-next-line no-await-in-loop -- see above
      const target = await trashTarget(trashDir, path.basename(task.dir));
      // eslint-disable-next-line no-await-in-loop -- see above
      await rename(task.dir, target);
      candidates.push({ task, bytes, outcome: 'trashed', detail: target });
    } catch (error) {
      candidates.push({ task, bytes, outcome: 'failed', detail: describeError(error) });
    }
  }
  return candidates;
}

/** `mcp-manus clean --older-than <Nd|Nh> [--yes]` (design D14.9). */
export async function runClean(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { 'older-than': { type: 'string' }, yes: { type: 'boolean' } } });
  const olderThanMs = values['older-than'] === undefined ? undefined : parseDuration(values['older-than']);
  if (olderThanMs === undefined) {
    console.error('Usage: mcp-manus clean --older-than <Nd|Nh> [--yes]');
    return 1;
  }
  const paths = resolvePaths(env);
  const candidates = await cleanTasks(paths, { olderThanMs, yes: values.yes === true });
  if (candidates.length === 0) {
    console.log('Nothing to clean.');
    return 0;
  }
  let total = 0;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const { task, bytes, outcome, detail } = candidates[i];
    total += bytes;
    console.log(`${outcome.toUpperCase().padEnd(7)}  ${formatBytes(bytes).padStart(9)}  ${task.record.status.padEnd(13)}  ${path.relative(paths.root, task.dir)}${detail ? `  ${detail}` : ''}`);
  }
  console.log(`\n${candidates.length} task(s), ${formatBytes(total)}.${values.yes ? '' : ' Re-run with --yes to move them to the Trash.'}`);
  return candidates.some((candidate) => candidate.outcome === 'failed') ? 1 : 0;
}
