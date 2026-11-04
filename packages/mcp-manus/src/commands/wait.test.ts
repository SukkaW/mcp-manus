/* eslint-disable no-console -- captures the command's output */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { ManusClient } from 'manus-api';
import { DEFAULT_ENVELOPE, FakeManus, fakeTimers } from '../../test/fake-manus';
import { createDelegation, replyToTask } from '../bridge/delegate';
import type { BridgeResult } from '../bridge/result';
import { defaultConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import { TASK_FILES } from '../records/layout';
import { createTaskDirectory, currentTurn, newTaskRecord, readTaskRecord, writeTaskRecord } from '../records/task-record';
import type { TaskRecord } from '../records/task-record';
import { followerAlive, runWait } from './wait';

async function exitedPid(): Promise<number> {
  const child = spawn('true');
  await once(child, 'exit');
  return child.pid!;
}

describe('commands/wait', () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  const output: string[] = [];
  const log = console.log;

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-wait-'));
    env = { MANUS_MCP_ROOT: root };
    console.log = (line: string) => {
      output.push(line);
    };
  });
  after(async () => {
    console.log = log;
    await rm(root, { recursive: true, force: true });
  });

  async function runningTask(taskId: string, follower: TaskRecord['follower']): Promise<string> {
    const paths = resolvePaths(env);
    const { dir, shortId } = await createTaskDirectory(paths, 'cli', taskId);
    const record = newTaskRecord({ short_id: shortId, title: taskId, client: { name: 'cli', version: null }, created_at: '2026-10-30T12:00:00+08:00', target: 'sandbox', working_directory: null, isolation: 'shared', agent_profile: { requested: 'standard', actual: null }, effort: { requested: null, actual: null }, output_schema: null });
    record.task_id = taskId;
    record.status = 'running';
    record.follower = follower;
    await writeTaskRecord(dir, record);
    return dir;
  }

  it('tells a live follower of the current turn from a dead or leftover one', async () => {
    const record = newTaskRecord({ short_id: 'x', title: 't', client: { name: 'cli', version: null }, created_at: '2026-11-03T15:00:00+08:00', target: 'sandbox', working_directory: null, isolation: 'shared', agent_profile: { requested: 'standard', actual: null }, effort: { requested: null, actual: null }, output_schema: null });
    expect(followerAlive(record)).toEqual(false);
    record.follower = { pid: process.pid, started_at: '2026-11-03T15:00:01+08:00' };
    expect(followerAlive(record)).toEqual(true);
    record.follower = { pid: await exitedPid(), started_at: '2026-11-03T15:00:01+08:00' };
    expect(followerAlive(record)).toEqual(false);
    // A live server whose follower ended before this turn opened.
    record.follower = { pid: process.pid, started_at: '2026-11-03T14:59:59+08:00' };
    expect(followerAlive(record)).toEqual(false);
  });

  it('watches the record while the follower is alive and returns once the task has settled', async () => {
    const dir = await runningTask('task-watch-0000000000', { pid: process.pid, started_at: '2026-10-30T12:00:00+08:00' });
    let polls = 0;
    const sleep = async (): Promise<void> => {
      polls++;
      if (polls === 2) {
        // The follower writes result.json before it marks the record settled.
        const result: BridgeResult = {
          status: 'completed', task_id: 'task-watch-0000000000', task_url: null, task_dir: dir, target: 'sandbox', working_directory: null, agent_profile: 'standard', effort: null, credits: 3,
          summary: 'All done.', result: null, changed_files: ['a.ts'], artifacts: [], open_questions: [], pending: null, notes: [], next: ''
        };
        await writeFile(path.join(dir, TASK_FILES.result), JSON.stringify(result));
        const record = await readTaskRecord(dir);
        record.status = 'completed';
        await writeTaskRecord(dir, record);
      }
    };
    output.length = 0;
    const code = await runWait(['task-watch-0000000000'], { mode: 'all', timeoutSeconds: undefined }, env, Date.now, sleep);
    expect(code).toEqual(0);
    expect(polls).toEqual(2);
    expect(JSON.parse(output.join('\n'))).toEqual({
      settled: ['task-watch-0000000000'],
      results: [{
        task_id: 'task-watch-0000000000',
        title: 'task-watch-0000000000',
        status: 'completed',
        task_url: null,
        summary: 'All done.',
        pending: null,
        result_counts: null,
        changed_file_count: 1,
        artifact_count: 0,
        notes: [],
        result_path: path.join(dir, TASK_FILES.result)
      }]
    });
  });

  it('does not trust a terminal status recorded before the new turn was seen running', async () => {
    const dir = await runningTask('task-stale-0000000000', { pid: process.pid, started_at: '2026-11-03T15:21:00+08:00' });
    const record = await readTaskRecord(dir);
    record.status = 'completed';
    record.turn = { n: 2, started_at: '2026-11-03T15:20:58+08:00', seen_running: false, cancelled_at: null };
    record.last_synced_at = '2026-11-03T15:21:00+08:00';
    await writeTaskRecord(dir, record);
    // Long after the grace period: the record was still written right after the reply.
    let now = Date.parse('2026-11-03T16:00:00+08:00');
    const sleep = (ms: number): Promise<void> => {
      now += ms;
      return Promise.resolve();
    };
    output.length = 0;
    const code = await runWait(['task-stale-0000000000'], { mode: 'all', timeoutSeconds: 3 }, env, () => now, sleep);
    expect(code).toEqual(1);
    expect((JSON.parse(output.join('\n')) as { results: Array<{ status: string }> }).results[0].status).toEqual('running');
  });

  it('polls the API for a stale record whose follower marker a live server left from an earlier turn', async () => {
    const fake = new FakeManus();
    const paths = resolvePaths(env);
    // The turn starts ten minutes ago on the real clock, which the CLI uses: past the grace, the fallback takes the API's stop at once.
    const ctx = { config: defaultConfig(), paths, client: new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch }), env: {}, clientName: 'claude' as const, clientVersion: null, clientLabel: 'Claude', timers: fakeTimers(Date.now() - 10 * 60 * 1000) };
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    fake.finishWith(first.task_id, { ...DEFAULT_ENVELOPE, summary: 'Turn two.' });
    fake.script(first.task_id, ['stopped']);
    // What a server without the stale-turn guard wrote right after the reply.
    const record = await readTaskRecord(first.task_dir);
    record.status = 'completed';
    record.last_synced_at = currentTurn(record).started_at;
    record.follower = { pid: process.pid, started_at: '2026-01-01T00:00:00+08:00' };
    await writeTaskRecord(first.task_dir, record);
    await mkdir(path.dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, '{"version":1}');

    const realFetch = fetch;
    globalThis.fetch = fake.fetch;
    output.length = 0;
    try {
      expect(await runWait([first.task_id], { mode: 'all', timeoutSeconds: undefined }, { ...env, MANUS_API_KEY: 'test-key' })).toEqual(0);
    } finally {
      globalThis.fetch = realFetch;
    }
    const printed = JSON.parse(output.join('\n')) as { results: Array<{ status: string, summary: string }> };
    expect(printed.results[0].status).toEqual('completed');
    expect(printed.results[0].summary).toInclude('Turn two.');
  });

  it('keeps polling the API when a reply opens a turn during the fallback', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running'];
    const paths = resolvePaths(env);
    // The CLI uses the real clock; the turns start now, so turn 2 is still within the grace.
    const ctx = { config: defaultConfig(), paths, client: new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch }), env: {}, clientName: 'claude' as const, clientVersion: null, clientLabel: 'Claude', timers: fakeTimers(Date.now()) };
    const started = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 0 });
    await mkdir(path.dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, '{"version":1}');

    let armed = true;
    // The reply lands during the fallback's first poll, which then reads turn 1's stop.
    const hooked: typeof fetch = async (input, init) => {
      if (armed && new URL(new Request(input, init).url).pathname === '/v2/task.detail') {
        armed = false;
        await replyToTask(ctx, { task_id: started.task_id, message: 'Second turn' }, { waitSeconds: 0 });
        fake.finishWith(started.task_id, { ...DEFAULT_ENVELOPE, summary: 'Turn two.' });
        fake.script(started.task_id, ['stopped', 'running', 'stopped'], 2);
      }
      return fake.fetch(input, init);
    };
    const realFetch = fetch;
    globalThis.fetch = hooked;
    output.length = 0;
    try {
      expect(await runWait([started.task_id], { mode: 'all', timeoutSeconds: undefined }, { ...env, MANUS_API_KEY: 'test-key' })).toEqual(0);
    } finally {
      globalThis.fetch = realFetch;
    }
    const printed = JSON.parse(output.join('\n')) as { results: Array<{ status: string, summary: string }> };
    expect(printed.results[0].status).toEqual('completed');
    expect(printed.results[0].summary).toInclude('Turn two.');
  });

  it('gives up at the timeout with exit 1 and reports the task as still running', async () => {
    await runningTask('task-slow-00000000000', { pid: process.pid, started_at: '2026-10-30T12:00:00+08:00' });
    let now = 0;
    const sleep = (ms: number): Promise<void> => {
      now += ms;
      return Promise.resolve();
    };
    output.length = 0;
    const code = await runWait(['task-slow-00000000000'], { mode: 'all', timeoutSeconds: 3 }, env, () => now, sleep);
    expect(code).toEqual(1);
    expect((JSON.parse(output.join('\n')) as { results: Array<{ status: string }> }).results[0].status).toEqual('running');
  });

  it('fails for a task without a local record', async () => {
    expect(await runWait(['no-such-task-000000000'], { mode: 'all', timeoutSeconds: undefined }, env)).toEqual(1);
  });
});
