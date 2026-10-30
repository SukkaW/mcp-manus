import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { wait } from 'foxts/wait';
import { ManusClient } from 'manus-api';
import { FakeManus, fakeTimers } from '../../test/fake-manus';
import { defaultConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import { TASK_FILES } from '../records/layout';
import type { TaskRecord } from '../records/task-record';
import { createDelegation } from './delegate';
import type { BridgeContext } from './delegate';
import { followerOf, followTask } from './follow';

describe('bridge/follow', () => {
  let root: string;

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-follow-'));
  });
  after(() => rm(root, { recursive: true, force: true }));

  it('keeps syncing a task left running until it settles, then clears the follower marker', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running', 'running', 'stopped'];
    const ctx: BridgeContext = {
      config: defaultConfig(),
      paths: resolvePaths({ MANUS_MCP_ROOT: root }),
      client: new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch }),
      env: {},
      clientName: 'claude',
      clientVersion: null,
      clientLabel: 'Claude',
      follow: followTask,
      timers: fakeTimers()
    };

    const result = await createDelegation(ctx, { prompt: 'Follow me', target: 'sandbox' }, { waitSeconds: 0 });
    expect(result.status).toEqual('running');

    const recordFile = path.join(result.task_dir, TASK_FILES.record);
    const follower = followerOf(result.task_id);
    expect(follower).not.toEqual(undefined);
    await follower;

    const record = JSON.parse(await readFile(recordFile, 'utf8')) as TaskRecord;
    expect(record.status).toEqual('completed');
    expect(record.follower).toEqual(null);
    expect(followerOf(result.task_id)).toEqual(undefined);
    expect(fake.requests.filter((request) => request.pathname === '/v2/task.detail').length).toBeGreaterThan(2);
  });

  it('records its pid while following and ignores a second follow of the same task', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running', 'stopped'];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timers = fakeTimers();
    const ctx: BridgeContext = {
      config: defaultConfig(),
      paths: resolvePaths({ MANUS_MCP_ROOT: root }),
      client: new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch }),
      env: {},
      clientName: 'claude',
      clientVersion: null,
      clientLabel: 'Claude',
      follow: followTask,
      // The first poll of the follower waits for the gate, so the marker can be read while it follows.
      timers: {
        now: timers.now,
        async sleep(ms, signal) {
          await gate;
          return timers.sleep(ms, signal);
        }
      }
    };

    const result = await createDelegation(ctx, { prompt: 'Follow twice', target: 'sandbox' }, { waitSeconds: 0 });
    const first = followerOf(result.task_id);
    followTask(ctx, { dir: result.task_dir, record: JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.record), 'utf8')) as TaskRecord });
    expect(followerOf(result.task_id)).toEqual(first);

    // The marker is written before the first poll.
    await wait(50);
    const following = JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.record), 'utf8')) as TaskRecord;
    expect(following.follower?.pid).toEqual(process.pid);

    release();
    await first;
    const done = JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.record), 'utf8')) as TaskRecord;
    expect(done.status).toEqual('completed');
    expect(done.follower).toEqual(null);
  });
});
