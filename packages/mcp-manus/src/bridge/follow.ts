import process from 'node:process';
import { localIsoString } from '../records/layout';
import { currentTurn, readTaskRecord, withTaskLock, writeTaskRecord } from '../records/task-record';
import { describeError } from '../errors';
import { outcomeSync, staleTurnWait, syncTask, waitingConfirmed } from './delegate';
import type { BridgeContext, LoadedTask } from './delegate';
import { waitForTask } from './poll';

/** Longer than any Manus task so far; the server process usually ends first, and `mcp-manus wait` then falls back to the API. */
const FOLLOW_MS = 24 * 60 * 60 * 1000;
/** Nothing waits on the follower, so it outwaits a reply's send with all its retries, or another sync's downloads, instead of giving up after 15 s. */
const FOLLOWER_LOCK_WAIT_MS = 15 * 60 * 1000;

const active = new Map<string, Promise<void>>();

/** Resolves when the follower of `taskId` has finished (tests); undefined when none is running. */
export function followerOf(taskId: string): Promise<void> | undefined {
  return active.get(taskId);
}

async function markFollower(ctx: BridgeContext, loaded: LoadedTask, follower: { pid: number, started_at: string } | null): Promise<void> {
  await withTaskLock(ctx.paths, loaded.record.short_id, async () => {
    const record = await readTaskRecord(loaded.dir);
    record.follower = follower;
    await writeTaskRecord(loaded.dir, record);
  }, FOLLOWER_LOCK_WAIT_MS);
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
    try {
      await markFollower(ctx, loaded, { pid: process.pid, started_at: localIsoString(new Date()) });
      const outcome = await waitForTask({
        ...ctx.timers,
        client: ctx.client,
        taskId,
        deadline: (ctx.timers?.now ?? Date.now)() + FOLLOW_MS,
        ...staleTurnWait(loaded.record, (ctx.timers?.now ?? Date.now)()),
        confirmWaiting: () => waitingConfirmed(ctx, taskId)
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
        // the record is gone or locked for good; `mcp-manus wait` treats a dead pid the same way
      }
    } finally {
      active.delete(taskId);
      if (next) followTask(ctx, next);
    }
  })();
  active.set(taskId, run);
}
