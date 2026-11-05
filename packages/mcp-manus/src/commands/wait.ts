/* eslint-disable no-console -- CLI output */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { wait } from 'foxts/wait';
import { waitForTasks } from '../bridge/delegate';
import type { BridgeContext } from '../bridge/delegate';
import { BEAT_LOCK_WAIT_MS, FOLLOWER_BEAT_MS, FOLLOWER_STALE_MS } from '../bridge/follow';
import { STALE_TERMINAL_GRACE_MS } from '../bridge/poll';
import { bridgeResultSchema, digestOf } from '../bridge/result';
import type { TaskDigest } from '../bridge/result';
import { resolvePaths } from '../config/paths';
import { describeError } from '../errors';
import { createContextFactory } from '../mcp/context';
import { TASK_FILES } from '../records/layout';
import { currentTurn, findTaskDir, processAlive, readTaskRecord } from '../records/task-record';
import type { TaskRecord } from '../records/task-record';

const POLL_MS = 1000;
/** The API fallback has no natural end; a day is longer than any task so far. */
const FALLBACK_WAIT_SECONDS = 24 * 60 * 60;

export interface WaitOptions {
  mode: 'any' | 'all',
  /** undefined waits until the tasks settle. */
  timeoutSeconds: number | undefined
}

/**
 * True while an MCP server follows the task: its process is alive and its follower beat recently. A marker
 * without recent beats may outlive its follower in a server that is still running, and trusting it would wait
 * on a record nobody writes. A beat from the future (the clock stepped back) counts only as far as a recent one.
 */
export function followerAlive(record: TaskRecord, now: number): boolean {
  return record.follower?.beat_at !== undefined
    && Math.abs(now - Date.parse(record.follower.beat_at)) < FOLLOWER_STALE_MS
    && processAlive(record.follower.pid);
}

/**
 * Polls a live follower's stale beat gets before the API takes over, about a beat period: after a wake the
 * follower's overdue beat comes within its next poll wait. Counted in polls, not time, because Node's clocks keep
 * running while the Mac sleeps; a sleep inside the grace then costs one poll instead of all of it.
 */
const BEAT_GRACE_POLLS = Math.ceil((FOLLOWER_BEAT_MS + BEAT_LOCK_WAIT_MS) / POLL_MS);

const settled = (status: string): boolean => status !== 'running' && status !== 'creating';

/** A server without the stale-turn guard may have recorded the previous turn's status when it synced right after a reply (P0 T11). */
function recordSettled(record: TaskRecord): boolean {
  if (!settled(record.status)) return false;
  const turn = currentTurn(record);
  return turn.n === 1 || turn.seen_running || Date.parse(record.last_synced_at ?? turn.started_at) - Date.parse(turn.started_at) >= STALE_TERMINAL_GRACE_MS;
}

/** The digest of the round's `result.json`, which the follower writes before it marks task.json settled. */
async function digestFromDisk(dir: string, record: TaskRecord): Promise<TaskDigest> {
  const trusted = recordSettled(record);
  if (trusted) {
    // Records synced by an older version hold the bare structured output instead.
    const stored = bridgeResultSchema.safeParse(JSON.parse(await readFile(path.join(dir, TASK_FILES.result), 'utf8').catch(() => 'null')));
    if (stored.success) return digestOf(stored.data, record.title, record.output_schema);
  }
  return {
    task_id: record.task_id!,
    title: record.title,
    status: !trusted || record.status === 'creating' ? 'running' : (record.status === 'create_failed' ? 'failed' : record.status),
    task_url: record.task_url,
    summary: '',
    pending: null,
    result_counts: null,
    changed_file_count: 0,
    artifact_count: 0,
    notes: [],
    result_path: null
  };
}

/**
 * `mcp-manus wait <task_id>... [--mode any|all] [--timeout N]` (design D16): watches `task.json` while a
 * server follows the task, so a background shell can wait without reading the API key; falls back to the
 * API when no live follower is recorded.
 */
export async function runWait(
  taskIds: readonly string[],
  options: WaitOptions,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = wait
): Promise<number> {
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
  const rows = new Map<string, TaskDigest>();
  let pending = [...taskIds];
  let ctx: BridgeContext | undefined;
  /** Each task's stale beat and the polls it has stayed unchanged. */
  const staleBeats = new Map<string, { beatAt: string, polls: number }>();
  let failure: unknown;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- one read per task per second
    const records = await Promise.all(pending.map(async (taskId) => [taskId, await readTaskRecord(dirs.get(taskId)!)] as const));
    // eslint-disable-next-line no-await-in-loop -- see above
    await Promise.all(records.map(async ([taskId, record]) => rows.set(taskId, await digestFromDisk(dirs.get(taskId)!, record))));
    pending = pending.filter((taskId) => !settled(rows.get(taskId)!.status));
    if (pending.length === 0 || (options.mode === 'any' && pending.length < records.length) || now() >= deadline) break;

    const unfollowed: string[] = [];
    for (let i = 0, len = records.length; i < len; i++) {
      const [taskId, record] = records[i];
      if (recordSettled(record) || followerAlive(record, now())) continue;
      // A server that does not beat never will, so only a beating follower gets the grace.
      const beatAt = record.follower?.beat_at;
      if (beatAt !== undefined && processAlive(record.follower!.pid)) {
        const seen = staleBeats.get(taskId);
        if (seen?.beatAt !== beatAt) {
          staleBeats.set(taskId, { beatAt, polls: 0 });
          continue;
        }
        if (++seen.polls < BEAT_GRACE_POLLS) continue;
      }
      unfollowed.push(taskId);
    }
    if (unfollowed.length > 0) {
      console.error(`No mcp-manus server is following ${unfollowed.join(', ')}; polling the Manus API instead.`);
      // eslint-disable-next-line no-await-in-loop -- created on the first fallback only
      ctx ??= await createContextFactory(env)({ name: 'mcp-manus' });
      const remaining = deadline === Infinity ? FALLBACK_WAIT_SECONDS : Math.max(0, Math.ceil((deadline - now()) / 1000));
      // waitForTasks syncs the records; a task whose turn a reply replaced comes back running before the deadline, so the next round reads them again.
      try {
        // eslint-disable-next-line no-await-in-loop -- see above
        await waitForTasks(ctx, pending, options.mode, { waitSeconds: remaining });
      } catch (error) {
        // The rows read from disk this round still go out, for the other tasks.
        failure = error;
        break;
      }
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- polling the record file
    await sleep(Math.min(POLL_MS, deadline - now()));
  }

  const results = taskIds.map((taskId) => rows.get(taskId)!);
  const settledIds: string[] = [];
  for (let i = 0, len = results.length; i < len; i++) {
    if (settled(results[i].status)) settledIds.push(results[i].task_id);
  }
  console.log(JSON.stringify({ settled: settledIds, results }, null, 2));
  if (failure !== undefined) {
    console.error(describeError(failure));
    return 1;
  }
  const done = options.mode === 'any' ? results.some((row) => settled(row.status)) : results.every((row) => settled(row.status));
  return done && !results.some((row) => row.status === 'failed') ? 0 : 1;
}
