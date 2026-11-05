import { waitWithAbort } from 'foxts/wait';
import { ManusApiError } from 'manus-api';
import type { ManusClient, Task } from 'manus-api';

/** Polling cadence of the sync path (design D11). */
const FAST_INTERVAL_MS = 5000;
const FAST_PHASE_MS = 60000;
const SLOW_INTERVAL_MS = 10000;
/** After `task.sendMessage` the API keeps reporting the old `stopped` for a few seconds (P0 T11). */
export const STALE_TERMINAL_GRACE_MS = 90000;
/** `not_found` right after `task.create` is transient (prior art). */
export const NOT_FOUND_GRACE_MS = 30000;
/** `task.detail` failing with a network error or 5xx keeps the wait going for this long before the error surfaces. */
export const OUTAGE_GRACE_MS = 120000;
const PROGRESS_EVERY_MS = 20000;
/** How long a read may run past the deadline, for one that starts at or near it. The call's later steps are bounded from the deadline as well. */
export const DEADLINE_READ_MS = 10000;
const MAX_TIMER_MS = (2 ** 31) - 1;

export interface WaitForTaskOptions {
  client: Pick<ManusClient, 'taskDetail'>,
  taskId: string,
  /** Absolute time (ms) at which to give up waiting. */
  deadline: number,
  /** Accept a terminal status only once `running` was seen, or after the grace period. */
  requireRunningFirst: boolean,
  /**
   * Called when `task.detail` reports `waiting`. Returning false keeps polling: a real waiting
   * state comes with a `status_update` event, while `task.detail` also shows `waiting` for a
   * moment between `running` and `stopped` (P2 smoke test). Unconfirmed waiting is accepted
   * after the grace period.
   */
  confirmWaiting?: (signal: AbortSignal) => Promise<boolean>,
  startedAt?: number,
  signal?: AbortSignal,
  onProgress?: (task: Task | undefined, elapsedMs: number) => void | Promise<void>,
  now?: () => number,
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
}

export interface WaitOutcome {
  /** The last `task.detail` seen; undefined when every read failed with a transient `not_found`. */
  task: Task | undefined,
  /** True when the task reached a state the caller must act on (not `running`). */
  settled: boolean,
  aborted: boolean
}

/** `running`, or `stopped` with background work still going (task-lifecycle docs). */
export function isActive(task: Task): boolean {
  return task.status === 'running' || (task.status === 'stopped' && task.has_running_background_jobs === true);
}

/** A stale `stopped` (after sendMessage) or `waiting` (after confirmAction) only counts once running was seen, or after the grace period. */
export function trustsTerminal(task: Task, seenRunning: boolean, elapsedMs: number): boolean {
  return seenRunning || task.status === 'error' || elapsedMs >= STALE_TERMINAL_GRACE_MS;
}

export async function waitForTask(options: WaitForTaskOptions): Promise<WaitOutcome> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? waitWithAbort;
  const startedAt = options.startedAt ?? now();
  let seenRunning = !options.requireRunningFirst;
  let lastProgress = startedAt;
  let waitingSince: number | undefined;
  let failingSince: number | undefined;
  let task: Task | undefined;

  for (;;) {
    if (options.signal?.aborted) return { task, settled: false, aborted: true };

    // Only a fresh read is judged below: re-judging the last task seen while polls fail would let the
    // stale-terminal grace accept a stopped that predates the outage.
    let fresh: Task | undefined;
    // A read that hangs ends at the deadline, so the call's time stays bounded; it then counts as an outage.
    const read = AbortSignal.timeout(Math.min(Math.max(options.deadline - now(), DEADLINE_READ_MS), MAX_TIMER_MS));
    const readSignal = options.signal ? AbortSignal.any([read, options.signal]) : read;
    try {
      // eslint-disable-next-line no-await-in-loop -- polling loop
      fresh = (await options.client.taskDetail(options.taskId, readSignal)).task;
      task = fresh;
      failingSince = undefined;
    } catch (error) {
      if (!(error instanceof ManusApiError)) throw error;
      const current = now();
      const stillCreating = error.status === 404 && current - startedAt < NOT_FOUND_GRACE_MS;
      const outage = error.status === 0 || error.status >= 500;
      if (outage) failingSince ??= current;
      const ridingOutOutage = outage && current - failingSince! < OUTAGE_GRACE_MS;
      if (!stillCreating && !ridingOutOutage) throw error;
    }

    if (fresh) {
      if (fresh.status === 'running') seenRunning = true;
      if (!isActive(fresh)) {
        let trustworthy = trustsTerminal(fresh, seenRunning, now() - startedAt);
        if (trustworthy && fresh.status === 'waiting' && options.confirmWaiting) {
          waitingSince ??= now();
          // eslint-disable-next-line no-await-in-loop -- polling loop
          trustworthy = (await options.confirmWaiting(readSignal).catch((error: unknown) => {
            if (readSignal.aborted) return false;
            throw error;
          })) || now() - waitingSince >= STALE_TERMINAL_GRACE_MS;
        }
        if (trustworthy) return { task: fresh, settled: true, aborted: false };
      }
    }

    const current = now();
    if (current >= options.deadline) return { task, settled: false, aborted: false };

    if (options.onProgress && current - lastProgress >= PROGRESS_EVERY_MS) {
      lastProgress = current;
      // eslint-disable-next-line no-await-in-loop -- polling loop
      await options.onProgress(task, current - startedAt);
    }

    const interval = current - startedAt < FAST_PHASE_MS ? FAST_INTERVAL_MS : SLOW_INTERVAL_MS;
    try {
      // eslint-disable-next-line no-await-in-loop -- polling loop
      await sleep(Math.min(interval, options.deadline - current), options.signal);
    } catch {
      return { task, settled: false, aborted: true };
    }
  }
}
