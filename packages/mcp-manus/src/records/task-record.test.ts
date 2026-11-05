import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { mock } from 'node:test';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { createFixedArray } from 'foxts/create-fixed-array';
import { asyncNoop } from 'foxts/noop';
import { wait } from 'foxts/wait';
import type { TaskEvent } from 'manus-api';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { locksDir, TASK_FILES } from './layout';
import {
  appendIndex, createTaskDirectory, findTaskDir, LockTimeoutError, mergeNewEvents, newTaskRecord, processAlive, readRawEvents, readTaskRecord, withTaskLock, writeTaskRecord
} from './task-record';
import type { TaskRecord } from './task-record';

function record(shortId: string, taskId: string | null): TaskRecord {
  const base = newTaskRecord({
    short_id: shortId,
    title: 'Test',
    client: { name: 'claude', version: '2.1.311' },
    created_at: '2026-10-29T16:00:00+08:00',
    target: 'sandbox',
    working_directory: null,
    isolation: 'shared',
    agent_profile: { requested: 'standard', actual: null },
    effort: { requested: null, actual: null },
    output_schema: null
  });
  base.task_id = taskId;
  return base;
}

const event = (id: string): TaskEvent => ({ id, timestamp: '1793260000000', type: 'user_stop' });

describe('records/task-record', () => {
  let root: string;
  let paths: BridgePaths;
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-records-'));
    paths = resolvePaths({ MANUS_MCP_ROOT: root });
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates distinct task directories with a raw events folder', async () => {
    const a = await createTaskDirectory(paths, 'claude', 'Same title');
    const b = await createTaskDirectory(paths, 'claude', 'Same title');
    expect(a.dir).not.toEqual(b.dir);
    expect(path.dirname(a.dir)).toEqual(path.dirname(b.dir));
    expect(await readFile(path.join(a.dir, TASK_FILES.rawDir, '..', TASK_FILES.record)).catch(() => 'missing')).toEqual('missing');
  });

  it('round-trips task.json', async () => {
    const { dir, shortId } = await createTaskDirectory(paths, 'codex', 'Round trip');
    const value = record(shortId, 'TASK000000000000000001');
    await writeTaskRecord(dir, value);
    expect(await readTaskRecord(dir)).toEqual(value);
  });

  it('appends only unseen events and reads them back in order', async () => {
    const { dir } = await createTaskDirectory(paths, 'claude', 'Events');
    expect(await readRawEvents(dir)).toEqual([]);
    const first = await mergeNewEvents(dir, [event('e1'), event('e2')]);
    expect(first.map((e) => e.id)).toEqual(['e1', 'e2']);
    const second = await mergeNewEvents(dir, [event('e1'), event('e2'), event('e3')]);
    expect(second.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect((await readRawEvents(dir)).map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);

    // A write torn mid-line must not swallow the next event.
    await appendFile(path.join(dir, TASK_FILES.rawEvents), '{"id":"e4","ty');
    await mergeNewEvents(dir, [event('e4'), event('e5')]);
    expect((await readRawEvents(dir)).map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
  });

  it('finds a task directory through the index, and by scanning when the index is missing', async () => {
    const { dir, shortId } = await createTaskDirectory(paths, 'claude', 'Indexed');
    await writeTaskRecord(dir, record(shortId, 'TASK000000000000000002'));
    expect(await findTaskDir(paths, 'TASK000000000000000002')).toEqual(dir);

    await appendIndex(paths, { task_id: 'TASK000000000000000002', dir: path.relative(root, dir), created_at: 'x' });
    expect(await findTaskDir(paths, 'TASK000000000000000002')).toEqual(dir);
    expect(await findTaskDir(paths, 'TASK000000000000000999')).toEqual(undefined);
  });

  it('serializes writers per task and clears stale locks', async () => {
    const order: string[] = [];
    await Promise.all([
      withTaskLock(paths, 'lock01', async () => {
        order.push('a-start');
        await wait(300);
        order.push('a-end');
      }),
      (async () => {
        await wait(50);
        await withTaskLock(paths, 'lock01', () => {
          order.push('b');
          return Promise.resolve();
        });
      })()
    ]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);

    const stale = path.join(locksDir(paths), 'lock02.lock');
    await mkdir(stale, { recursive: true });
    const old = new Date(Date.now() - 120000);
    await utimes(stale, old, old);
    expect(await withTaskLock(paths, 'lock02', () => Promise.resolve('ran'))).toEqual('ran');

    // A fresh lock whose owner has exited (a killed server) is cleared at once.
    const child = spawn('true');
    await once(child, 'exit');
    const orphaned = path.join(locksDir(paths), 'lock03.lock');
    await mkdir(orphaned, { recursive: true });
    await writeFile(path.join(orphaned, 'pid'), String(child.pid));
    expect(await withTaskLock(paths, 'lock03', () => Promise.resolve('ran'))).toEqual('ran');
  });

  it('lets one contender at a time take over a lock whose owner has exited', async () => {
    const child = spawn('true');
    await once(child, 'exit');
    const orphaned = path.join(locksDir(paths), 'lock09.lock');
    const race = async () => {
      await mkdir(orphaned, { recursive: true });
      await writeFile(path.join(orphaned, 'pid'), String(child.pid));
      let holders = 0;
      let most = 0;
      await Promise.all(createFixedArray(8).map(() => withTaskLock(paths, 'lock09', async () => {
        most = Math.max(most, ++holders);
        await wait(20);
        holders--;
      })));
      return most;
    };
    // The race does not show on every try.
    for (let round = 0; round < 4; round++) {
      // eslint-disable-next-line no-await-in-loop -- one race per round
      expect(await race()).toEqual(1);
    }
  }).timeout(15000);

  it('ends a lock wait when the caller\'s signal fires', async () => {
    const started = Date.now();
    await withTaskLock(paths, 'lock10', async () => {
      await expect(withTaskLock(paths, 'lock10', asyncNoop, 10000, AbortSignal.timeout(100))).toBeRejectedWith(LockTimeoutError);
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('leaves a takeover in progress to its holder for as long as a lock stays fresh', async () => {
    const child = spawn('true');
    await once(child, 'exit');
    const orphaned = path.join(locksDir(paths), 'lock11.lock');
    await mkdir(orphaned, { recursive: true });
    await writeFile(path.join(orphaned, 'pid'), String(child.pid));
    // A holder that stalled ten seconds into its takeover still owns it.
    const guard = `${orphaned}.takeover`;
    await mkdir(guard);
    const stalled = new Date(Date.now() - 10000);
    await utimes(guard, stalled, stalled);
    await expect(withTaskLock(paths, 'lock11', asyncNoop, 600)).toBeRejectedWith(LockTimeoutError);
    expect((await stat(guard)).isDirectory()).toEqual(true);
  });

  it('keeps a held lock fresh, so a long hold is not taken for a dead one', async () => {
    const lock = path.join(locksDir(paths), 'lock04.lock');
    mock.timers.enable({ apis: ['setInterval'] });
    try {
      await withTaskLock(paths, 'lock04', async () => {
        const old = new Date(Date.now() - 120000);
        await utimes(lock, old, old);
        mock.timers.tick(15000);
        // The refresh's utimes runs on its own; poll for it with a limit instead of a fixed wait.
        for (let i = 0; i < 200; i++) {
          // eslint-disable-next-line no-await-in-loop -- polling for the refresh
          if (Date.now() - (await stat(lock)).mtimeMs < 5000) break;
          // eslint-disable-next-line no-await-in-loop -- see above
          await wait(10);
        }
        expect(Date.now() - (await stat(lock)).mtimeMs).toBeLessThan(5000);
      });
    } finally {
      mock.timers.reset();
    }
  });

  it('keeps the pid file a bare pid and leaves a lock that another holder took over', async () => {
    const lock = path.join(locksDir(paths), 'lock05.lock');
    await withTaskLock(paths, 'lock05', async () => {
      // Older mcp-manus versions read this file as a number.
      expect(await readFile(path.join(lock, 'pid'), 'utf8')).toEqual(String(process.pid));
      await rm(lock, { recursive: true, force: true });
      await mkdir(lock);
      await writeFile(path.join(lock, 'pid'), String(process.pid));
      await writeFile(path.join(lock, 'token'), 'another-holder');
    });
    expect(await readFile(path.join(lock, 'token'), 'utf8')).toEqual('another-holder');
  });

  it('waits for a held lock as long as the caller allows', async () => {
    let release!: () => void;
    const held = withTaskLock(paths, 'lock06', () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    await wait(50);
    await expect(withTaskLock(paths, 'lock06', () => Promise.resolve('ran'), 100)).toBeRejectedWith(LockTimeoutError, 'being updated by another mcp-manus process');
    const patient = withTaskLock(paths, 'lock06', () => Promise.resolve('ran'), 5000);
    await wait(300);
    release();
    await held;
    expect(await patient).toEqual('ran');
  });

  it('counts a process it may not signal as alive', async () => {
    // pid 1 belongs to root, so `kill -0` from a normal user fails with EPERM.
    expect(processAlive(1)).toEqual(true);
    const child = spawn('true');
    await once(child, 'exit');
    expect(processAlive(child.pid!)).toEqual(false);
  });
});
