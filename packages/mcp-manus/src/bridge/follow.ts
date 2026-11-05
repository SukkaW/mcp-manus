import process from 'node:process';
import { noop } from 'foxts/noop';
import { localIsoString } from '../records/layout';
import { currentTurn, readTaskRecord, withTaskLock, writeTaskRecord } from '../records/task-record';
import { describeError } from '../errors';
import { outcomeSync, staleTurnWait, syncTask, waitingConfirmed } from './delegate';
import type { BridgeContext, LoadedTask } from './delegate';
import type { TaskRecord } from '../records/task-record';
import { waitForTask } from './poll';

/** Longer than any Manus task so far; the server process usually ends first, and `mcp-manus wait` then falls back to the API. */
const FOLLOW_MS = 24 * 60 * 60 * 1000;
/** Nothing waits on the follower, so it outwaits a reply's send with all its retries, or another sync's downloads, instead of giving up after 15 s. */
const FOLLOWER_LOCK_WAIT_MS = 15 * 60 * 1000;
/** How often a follower refreshes `beat_at` on its marker. */
export const FOLLOWER_BEAT_MS = 60 * 1000;
/** A beat that waits longer for the task lock is skipped. */
export const BEAT_LOCK_WAIT_MS = 5000;
/**
 * Two missed beats, and the third late by its lock wait and by `beat_at`'s whole seconds: past that the follower is
 * gone even when its server is not, e.g. it could not clear its marker.
 */
export const FOLLOWER_STALE_MS = (3 * FOLLOWER_BEAT_MS) + BEAT_LOCK_WAIT_MS + 1000;

const active = new Map<string, Promise<void>>();

/** Resolves when the follower of `taskId` has finished (tests); undefined when none is running. */
export function followerOf(taskId: string): Promise<void> | undefined {
  return active.get(taskId);
}

async function markFollower(ctx: BridgeContext, loaded: LoadedTask, follower: TaskRecord['follower']): Promise<void> {
  await withTaskLock(ctx.paths, loaded.record.short_id, async () => {
    const record = await readTaskRecord(loaded.dir);
    record.follower = follower;
    await writeTaskRecord(loaded.dir, record);
  }, FOLLOWER_LOCK_WAIT_MS);
}

/** Refreshes this follower's marker; a marker that is no longer its own (cleared, or another follower's) is left alone. */
export async function beatFollower(ctx: BridgeContext, loaded: LoadedTask, startedAt: string): Promise<void> {
  await withTaskLock(ctx.paths, loaded.record.short_id, async () => {
    const record = await readTaskRecord(loaded.dir);
    if (record.follower?.pid !== process.pid || record.follower.started_at !== startedAt) return;
    record.follower.beat_at = localIsoString(new Date());
    await writeTaskRecord(loaded.dir, record);
  }, BEAT_LOCK_WAIT_MS);
}

/**
 * Keeps polling a task the caller left running and writes the final record when it settles, so
 * `mcp-manus wait` can watch `task.json` without an API key (design D16). One follower per task
 * per process; the request's abort signal does not stop it.
 */
export function followTask(ctx: BridgeContext, loaded: LoadedTask): void {
  const taskId = loaded.record.task_id;
  if (!taskId || active.has(taskId)) return;
  const run = (async () => {
    let next: LoadedTask | undefined;
    let beats: NodeJS.Timeout | undefined;
    try {
      const startedAt = localIsoString(new Date());
      await markFollower(ctx, loaded, { pid: process.pid, started_at: startedAt, beat_at: startedAt });
      beats = setInterval(() => beatFollower(ctx, loaded, startedAt).catch(noop), FOLLOWER_BEAT_MS);
      beats.unref();
      const outcome = await waitForTask({
        ...ctx.timers,
        client: ctx.client,
        taskId,
        deadline: (ctx.timers?.now ?? Date.now)() + FOLLOW_MS,
        ...staleTurnWait(loaded.record, (ctx.timers?.now ?? Date.now)()),
        confirmWaiting: (signal) => waitingConfirmed(ctx, taskId, signal)
      });
      const watched = currentTurn(loaded.record).n;
      const result = await syncTask(ctx, loaded, { ...outcomeSync(outcome), clearFollower: true, lockWaitMs: FOLLOWER_LOCK_WAIT_MS });
      // A reply sent meanwhile opened a turn this follower did not watch; a new follower takes it over.
      if (result.status === 'running' && currentTurn(loaded.record).n !== watched) next = loaded;
      ctx.log?.info(`follower ${taskId} ended with ${loaded.record.status}`);
    } catch (error) {
      ctx.log?.error(`follower ${taskId} failed: ${describeError(error)}`);
      try {
        await markFollower(ctx, loaded, null);
      } catch {
        // the record is gone or locked for good; the marker stops beating, so `mcp-manus wait` stops trusting it
      }
    } finally {
      clearInterval(beats);
      active.delete(taskId);
      if (next) followTask(ctx, next);
    }
  })();
  active.set(taskId, run);
}
