/* eslint-disable no-console -- CLI output */
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { mkdir, rename, stat } from 'node:fs/promises';
import { removeWorktree } from '../bridge/worktree';
import type { WorktreeRemoval } from '../bridge/worktree';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { defaultExecFile } from '../credentials/exec';
import type { ExecFile } from '../credentials/exec';
import { describeError } from '../errors';
import { TASK_FILES } from '../records/layout';
import { directorySize, formatBytes } from '../records/size';
import { listTasks, readTaskRecord, withSyncLock, withTaskLock } from '../records/task-record';
import type { ListedTask } from '../records/task-record';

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
      // Locked like a sync, so no sync writes into the directory while it moves; a sync since the listing keeps the task.
      // eslint-disable-next-line no-await-in-loop -- sequential, each may run git
      candidates.push(await withSyncLock(paths, task.record.short_id, () => withTaskLock(paths, task.record.short_id, async () => {
        const record = await readTaskRecord(task.dir);
        if (!FINISHED.has(record.status) || lastActivity({ ...task, record }) >= cutoff) {
          return { task, bytes, outcome: 'skipped', detail: `updated since it was listed (now ${record.status})` } satisfies CleanCandidate;
        }
        let target: string | undefined;
        const trash = async () => {
          await mkdir(trashDir, { recursive: true });
          target = await trashTarget(trashDir, path.basename(task.dir));
          await rename(task.dir, target);
        };
        if (record.worktree) {
          let removal: WorktreeRemoval;
          try {
            removal = await removeWorktree(record.worktree.repo, path.join(task.dir, TASK_FILES.worktree), trash, options.execFile ?? defaultExecFile);
          } catch (error) {
            if (target !== undefined) return { task, bytes, outcome: 'trashed', detail: `${target} (git still lists the worktree: ${describeError(error)})` } satisfies CleanCandidate;
            throw error;
          }
          if (removal === 'dirty') {
            return { task, bytes, outcome: 'skipped', detail: `worktree has uncommitted changes (${record.worktree.repo}, branch ${record.worktree.branch})` } satisfies CleanCandidate;
          }
        }
        if (target === undefined) await trash();
        return { task, bytes, outcome: 'trashed', detail: target! } satisfies CleanCandidate;
      })));
    } catch (error) {
      candidates.push({ task, bytes, outcome: 'failed', detail: describeError(error) });
    }
  }
  return candidates;
}

/** `mcp-manus clean --older-than <Nd|Nh> [--yes]` (design D14.9). */
export async function runClean(options: Pick<CleanOptions, 'olderThanMs' | 'yes'>, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const paths = resolvePaths(env);
  const candidates = await cleanTasks(paths, options);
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
  console.log(`\n${candidates.length} task(s), ${formatBytes(total)}.${options.yes ? '' : ' Re-run with --yes to move them to the Trash.'}`);
  return candidates.some((candidate) => candidate.outcome === 'failed') ? 1 : 0;
}
