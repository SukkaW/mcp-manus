import { describe, it } from 'mocha';
import { expect } from 'earl';
import { ManusApiError } from 'manus-api';
import type { Task } from 'manus-api';
import { fakeTimers } from '../../test/fake-manus';
import { DEADLINE_READ_MS, waitForTask } from './poll';

function scriptedClient(statuses: Array<Task['status'] | 'not_found' | 'network' | 'http_502'>) {
  let calls = 0;
  return {
    calls: () => calls,
    taskDetail(taskId: string) {
      const status = statuses[Math.min(calls, statuses.length - 1)];
      calls++;
      if (status === 'not_found') return Promise.reject(new ManusApiError('task not found', { status: 404, code: 'not_found' }));
      if (status === 'network') return Promise.reject(new ManusApiError('fetch failed', { status: 0, code: 'network' }));
      if (status === 'http_502') return Promise.reject(new ManusApiError('bad gateway', { status: 502, code: 'http_502' }));
      return Promise.resolve({ task: { id: taskId, status } });
    }
  };
}

describe('bridge/poll', () => {
  it('lets a read at or past the deadline run DEADLINE_READ_MS, then cuts it off as an outage', async () => {
    const timers = fakeTimers();
    const abortedAtStart: boolean[] = [];
    const client = {
      taskDetail(_taskId: string, signal?: AbortSignal) {
        abortedAtStart.push(signal!.aborted);
        return new Promise<never>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(new ManusApiError('aborted', { status: 0, code: 'network' })), { once: true });
        });
      }
    };
    const started = Date.now();
    const outcome = await waitForTask({ client, taskId: 't', deadline: timers.now() - 1000, requireRunningFirst: false, ...timers });
    expect(outcome.settled).toEqual(false);
    expect(abortedAtStart).toEqual([false]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(DEADLINE_READ_MS - 100);
  }).timeout(DEADLINE_READ_MS + 5000);

  it('gives each read a signal that the wait\'s own signal also ends, and a confirmation check the same one', async () => {
    const timers = fakeTimers();
    const stop = new AbortController();
    const seen: AbortSignal[] = [];
    const client = {
      taskDetail(taskId: string, signal?: AbortSignal) {
        seen.push(signal!);
        return Promise.resolve({ task: { id: taskId, status: 'waiting' as const } });
      }
    };
    const outcome = await waitForTask({
      client,
      taskId: 't',
      deadline: timers.now() + 600000,
      requireRunningFirst: false,
      signal: stop.signal,
      confirmWaiting(signal) {
        seen.push(signal);
        stop.abort();
        return Promise.reject(new Error('cut off'));
      },
      ...timers
    });
    expect(outcome.aborted).toEqual(true);
    expect(seen.length).toEqual(2);
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0].aborted).toEqual(true);
  });

  it('rides out network errors and 5xx for two minutes, then surfaces them', async () => {
    const timers = fakeTimers();
    const client = scriptedClient(['running', 'network', 'http_502', 'running', 'stopped']);
    const outcome = await waitForTask({ client, taskId: 't', deadline: timers.now() + 600000, requireRunningFirst: false, ...timers });
    expect(outcome.settled).toEqual(true);
    expect(client.calls()).toEqual(5);

    // A stale stopped seen before the outage must not be accepted once the 90 s grace passes during it.
    const staleThenDown = fakeTimers();
    const stale = scriptedClient(['stopped', 'network']);
    await expect(waitForTask({ client: stale, taskId: 't', deadline: staleThenDown.now() + 600000, requireRunningFirst: true, ...staleThenDown })).toBeRejectedWith(ManusApiError, 'fetch failed');

    const down = fakeTimers();
    const start = down.now();
    const outage = scriptedClient(['running', 'network']);
    await expect(waitForTask({ client: outage, taskId: 't', deadline: down.now() + 600000, requireRunningFirst: false, ...down })).toBeRejectedWith(ManusApiError, 'fetch failed');
    expect(down.now() - start).toBeGreaterThanOrEqual(120000);
    expect(down.now() - start).toBeLessThan(140000);
  });

  it('returns as soon as a terminal status is seen when running was not required first', async () => {
    const timers = fakeTimers();
    const client = scriptedClient(['running', 'running', 'stopped']);
    const outcome = await waitForTask({ client, taskId: 't', deadline: timers.now() + 600000, requireRunningFirst: false, ...timers });
    expect(outcome).toEqual({ task: { id: 't', status: 'stopped' }, settled: true, aborted: false });
    expect(client.calls()).toEqual(3);
    expect(timers.sleeps).toEqual([5000, 5000]);
  });

  it('ignores a stale stopped until running was seen, with a 90 s fallback', async () => {
    const timers = fakeTimers();
    const client = scriptedClient(['stopped', 'stopped', 'running', 'stopped']);
    const outcome = await waitForTask({ client, taskId: 't', deadline: timers.now() + 600000, requireRunningFirst: true, ...timers });
    expect(outcome.settled).toEqual(true);
    expect(client.calls()).toEqual(4);

    const stale = fakeTimers();
    const stuck = scriptedClient(['stopped']);
    const fallback = await waitForTask({ client: stuck, taskId: 't', deadline: stale.now() + 600000, requireRunningFirst: true, ...stale });
    expect(fallback.settled).toEqual(true);
    expect(stale.now() - 1_793_260_000_000).toBeGreaterThanOrEqual(90000);
  });

  it('slows down after the first minute and gives up at the deadline', async () => {
    const timers = fakeTimers();
    const client = scriptedClient(['running']);
    const outcome = await waitForTask({ client, taskId: 't', deadline: timers.now() + 100000, requireRunningFirst: false, ...timers });
    expect(outcome.settled).toEqual(false);
    expect(outcome.aborted).toEqual(false);
    expect(timers.sleeps.slice(0, 12).every((ms) => ms === 5000)).toEqual(true);
    expect(timers.sleeps.slice(12).every((ms) => ms <= 10000)).toEqual(true);
    expect(timers.now() - 1_793_260_000_000).toEqual(100000);
  });

  it('treats not_found right after creation as transient', async () => {
    const timers = fakeTimers();
    const client = scriptedClient(['not_found', 'running', 'stopped']);
    const outcome = await waitForTask({ client, taskId: 't', deadline: timers.now() + 600000, requireRunningFirst: false, ...timers });
    expect(outcome.settled).toEqual(true);

    const late = fakeTimers();
    late.advance(0);
    const lateClient = scriptedClient(['not_found']);
    await expect(waitForTask({ client: lateClient, taskId: 't', deadline: late.now() + 600000, requireRunningFirst: false, startedAt: late.now() - 60000, ...late }))
      .toBeRejectedWith(ManusApiError);
  });

  it('keeps polling through an unconfirmed waiting status and accepts a confirmed one', async () => {
    const timers = fakeTimers();
    const client = scriptedClient(['running', 'waiting', 'waiting', 'stopped']);
    let confirmations = 0;
    const outcome = await waitForTask({
      client,
      taskId: 't',
      deadline: timers.now() + 600000,
      requireRunningFirst: false,
      confirmWaiting() {
        confirmations++;
        return Promise.resolve(false);
      },
      ...timers
    });
    expect(outcome.task?.status).toEqual('stopped');
    expect(confirmations).toEqual(2);

    const confirmed = fakeTimers();
    const waiting = scriptedClient(['running', 'waiting']);
    const settled = await waitForTask({ client: waiting, taskId: 't', deadline: confirmed.now() + 600000, requireRunningFirst: false, confirmWaiting: () => Promise.resolve(true), ...confirmed });
    expect(settled.task?.status).toEqual('waiting');
    expect(waiting.calls()).toEqual(2);

    const unexplained = fakeTimers();
    const stuck = scriptedClient(['running', 'waiting']);
    const accepted = await waitForTask({ client: stuck, taskId: 't', deadline: unexplained.now() + 600000, requireRunningFirst: false, confirmWaiting: () => Promise.resolve(false), ...unexplained });
    expect(accepted.task?.status).toEqual('waiting');
    expect(unexplained.now() - 1_793_260_000_000).toBeGreaterThanOrEqual(90000);
  });

  it('reports progress every 20 s and stops on abort', async () => {
    const timers = fakeTimers();
    const client = scriptedClient(['running']);
    const progress: number[] = [];
    const controller = new AbortController();
    const outcome = await waitForTask({
      client,
      taskId: 't',
      deadline: timers.now() + 600000,
      requireRunningFirst: false,
      signal: controller.signal,
      onProgress(_task, elapsedMs) {
        progress.push(elapsedMs);
        if (progress.length === 2) controller.abort();
      },
      ...timers
    });
    expect(outcome.aborted).toEqual(true);
    expect(progress).toEqual([20000, 40000]);
  });
});
