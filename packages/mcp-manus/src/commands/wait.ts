/* eslint-disable no-console -- CLI output */
import process from 'node:process';
import { wait } from 'foxts/wait';
import { waitForTasks } from '../bridge/delegate';
import { resolvePaths } from '../config/paths';
import { createContextFactory } from '../mcp/context';
import { findTaskDir, processAlive, readTaskRecord } from '../records/task-record';
import type { TaskRecord } from '../records/task-record';

const POLL_MS = 1000;
/** The API fallback has no natural end; a day is longer than any task so far. */
const FALLBACK_WAIT_SECONDS = 24 * 60 * 60;

export interface WaitOptions {
  mode: 'any' | 'all',
  /** undefined waits until the tasks settle. */
  timeoutSeconds: number | undefined
}

interface WaitRow {
  task_id: string,
  status: string,
  task_dir: string
}

/** True while the MCP server process named in the record is alive. */
export function followerAlive(record: TaskRecord): boolean {
  return record.follower !== null && processAlive(record.follower.pid);
}

const settled = (status: string): boolean => status !== 'running' && status !== 'creating';

/**
 * `mcp-manus wait <task_id>... [--mode any|all] [--timeout N]` (design D16): watches `task.json` while a
 * server follows the task, so a background shell can wait without reading the API key; falls back to the
 * API when no live follower is recorded.
 */
export async function runWait(taskIds: readonly string[], options: WaitOptions, env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now, sleep: (ms: number) => Promise<void> = wait): Promise<number> {
  const paths = resolvePaths(env);
  const dirs = new Map<string, string>();
  for (let i = 0, len = taskIds.length; i < len; i++) {
    // eslint-disable-next-line no-await-in-loop -- a handful of index lookups
    const dir = await findTaskDir(paths, taskIds[i]);
    if (!dir) {
      console.error(`No local record for task ${taskIds[i]}. Only tasks created through manus_delegate can be used here.`);
      return 1;
    }
    dirs.set(taskIds[i], dir);
  }

  const deadline = options.timeoutSeconds === undefined ? Infinity : now() + options.timeoutSeconds * 1000;
  const rows = new Map<string, WaitRow>();
  let pending = [...taskIds];
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- one read per task per second
    const records = await Promise.all(pending.map(async (taskId) => [taskId, await readTaskRecord(dirs.get(taskId)!)] as const));
    for (let i = 0, len = records.length; i < len; i++) {
      const [taskId, record] = records[i];
      rows.set(taskId, { task_id: taskId, status: record.status, task_dir: dirs.get(taskId)! });
    }
    pending = pending.filter((taskId) => !settled(rows.get(taskId)!.status));
    if (pending.length === 0 || (options.mode === 'any' && pending.length < records.length) || now() >= deadline) break;

    const unfollowed: string[] = [];
    for (let i = 0, len = records.length; i < len; i++) {
      const [taskId, record] = records[i];
      if (!settled(record.status) && !followerAlive(record)) unfollowed.push(taskId);
    }
    if (unfollowed.length > 0) {
      console.error(`No mcp-manus server is following ${unfollowed.join(', ')}; polling the Manus API instead.`);
      // eslint-disable-next-line no-await-in-loop -- runs once, then the loop ends
      const ctx = await createContextFactory(env)({ name: 'mcp-manus' });
      const remaining = deadline === Infinity ? FALLBACK_WAIT_SECONDS : Math.max(0, Math.ceil((deadline - now()) / 1000));
      // eslint-disable-next-line no-await-in-loop -- see above
      const results = await waitForTasks(ctx, pending, options.mode, { waitSeconds: remaining });
      for (let i = 0, len = results.length; i < len; i++) {
        rows.set(results[i].task_id, { task_id: results[i].task_id, status: results[i].status, task_dir: results[i].task_dir });
      }
      break;
    }
    // eslint-disable-next-line no-await-in-loop -- polling the record file
    await sleep(Math.min(POLL_MS, deadline - now()));
  }

  const results = taskIds.map((taskId) => rows.get(taskId)!);
  console.log(JSON.stringify({ results }, null, 2));
  const done = options.mode === 'any' ? results.some((row) => settled(row.status)) : results.every((row) => settled(row.status));
  return done && !results.some((row) => row.status === 'failed') ? 0 : 1;
}
