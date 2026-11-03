import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { ManusClient } from 'manus-api';
import { DEFAULT_ENVELOPE, FakeManus, fakeTimers } from '../../test/fake-manus';
import { createDelegation, digestTasks, getTask, replyToTask, waitForTasks } from '../bridge/delegate';
import type { BridgeContext } from '../bridge/delegate';
import { defaultConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import { locksDir, normalizeClientName, TASK_FILES } from '../records/layout';
import { currentTurn, findTaskDir, readTaskRecord, withSyncLock, withTaskLock } from '../records/task-record';
import { clientLabel } from './context';
import type { McpClientInfo } from './context';
import { createServer } from './server';
import { cancelTask, getTaskState, TASKS_EXTENSION, taskHandleId } from './tasks';

interface RpcResponse {
  result?: Record<string, unknown>,
  error?: { code: number, message: string }
}

/** Speaks 2026-07-28 on the wire the way Claude Code does: a per-request `_meta` envelope, no `initialize`. */
class RawClient {
  private id = 0;
  private readonly pending = new Map<number, (response: RpcResponse) => void>();

  constructor(private readonly transport: InMemoryTransport) {
    // eslint-disable-next-line sukka/unicorn/prefer-add-event-listener -- Transport exposes a callback property, not an EventTarget
    transport.onmessage = (message) => {
      const response = message as { id?: number } & RpcResponse;
      if (typeof response.id !== 'number') return;
      this.pending.get(response.id)?.(response);
      this.pending.delete(response.id);
    };
  }

  request(method: string, params: Record<string, unknown> = {}, withTasks = true): Promise<RpcResponse> {
    const id = ++this.id;
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.312' },
      'io.modelcontextprotocol/clientCapabilities': withTasks ? { extensions: { [TASKS_EXTENSION]: {} } } : {}
    };
    const promise = new Promise<RpcResponse>((resolve) => {
      this.pending.set(id, resolve);
    });
    void this.transport.send({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } });
    return promise;
  }
}

const HANDLE = /^manus-(.+)-\d+$/;
const manusTaskId = (handle: string) => HANDLE.exec(handle)![1];

interface ToolResult {
  content: Array<{ type: string, text: string }>,
  structuredContent: { status: string, pending: { text: string } | null }
}

describe('mcp/tasks', () => {
  let root: string;
  let fake: FakeManus;
  let timers: ReturnType<typeof fakeTimers>;
  let client: RawClient;
  let server: StdioServerHandle;
  const serverErrors: string[] = [];

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-tasks-'));
    fake = new FakeManus();
    timers = fakeTimers();
    const config = defaultConfig();
    config.device_id = null;
    const getContext = (clientInfo: McpClientInfo | undefined): Promise<BridgeContext> => {
      const clientName = normalizeClientName(clientInfo?.name);
      return Promise.resolve({
        config,
        paths: resolvePaths({ MANUS_MCP_ROOT: root }),
        client: new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch }),
        env: {},
        clientName,
        clientVersion: clientInfo?.version ?? null,
        clientLabel: clientLabel(clientName, clientInfo?.name),
        timers
      });
    };

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    server = serveStdio(() => createServer({ getContext }), { transport: serverTransport, onerror: (error) => serverErrors.push(error.message) });
    await clientTransport.start();
    client = new RawClient(clientTransport);
  });

  after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  async function delegate(args: Record<string, unknown> = {}): Promise<string> {
    const response = await client.request('tools/call', { name: 'manus_delegate', arguments: { prompt: 'Say OK', target: 'sandbox', ...args } });
    expect(response.error).toEqual(undefined);
    expect(response.result!.resultType).toEqual('task');
    return response.result!.taskId as string;
  }

  it('advertises the tasks extension on server/discover', async () => {
    const response = await client.request('server/discover');
    const capabilities = response.result!.capabilities as { extensions: Record<string, unknown> };
    expect(capabilities.extensions[TASKS_EXTENSION]).toEqual({});
  });

  it('answers manus_delegate with a task handle and completes it through tasks/get', async () => {
    const response = await client.request('tools/call', { name: 'manus_delegate', arguments: { prompt: 'Say OK', target: 'sandbox', wait_seconds: 600 } });
    const handle = response.result!;
    expect(handle.resultType).toEqual('task');
    expect(handle.status).toEqual('working');
    expect(handle.ttlMs).toEqual(null);
    expect(handle.pollIntervalMs).toEqual(10000);
    expect(typeof handle.createdAt).toEqual('string');
    const taskId = manusTaskId(handle.taskId as string);
    expect(handle.taskId).toEqual(taskHandleId(taskId, 1));
    // The handle came back without waiting: no task.detail call yet.
    expect(fake.state(taskId).detailCalls).toEqual(0);

    const working = await client.request('tasks/get', { taskId: handle.taskId });
    expect(working.result!.status).toEqual('working');
    expect(working.result!.statusMessage).toEqual('running for 0 s');
    const record = await readTaskRecord((await findTaskDir(resolvePaths({ MANUS_MCP_ROOT: root }), taskId))!);
    expect(record.turn).toEqual({ n: 1, started_at: record.turn!.started_at, seen_running: true, cancelled_at: null });

    const done = await client.request('tasks/get', { taskId: handle.taskId });
    expect(done.result!.resultType).toEqual('complete');
    expect(done.result!.status).toEqual('completed');
    const result = done.result!.result as ToolResult;
    expect(result.structuredContent.status).toEqual('completed');
    expect(result.content[0].text).toInclude('"status": "completed"');
  });

  it('a reply opens a second handle and ignores the stale stopped until running is seen', async () => {
    const first = await delegate();
    await client.request('tasks/get', { taskId: first });
    await client.request('tasks/get', { taskId: first });
    const taskId = manusTaskId(first);

    const reply = await client.request('tools/call', { name: 'manus_reply', arguments: { task_id: taskId, message: 'Go on.' } });
    expect(reply.result!.taskId).toEqual(taskHandleId(taskId, 2));

    // The fake answers stopped, running, stopped after sendMessage (P0 T11).
    const stale = await client.request('tasks/get', { taskId: reply.result!.taskId });
    expect(stale.result!.status).toEqual('working');
    expect(stale.result!.statusMessage).toEqual('stopped for 0 s');
    const running = await client.request('tasks/get', { taskId: reply.result!.taskId });
    expect(running.result!.status).toEqual('working');
    const done = await client.request('tasks/get', { taskId: reply.result!.taskId });
    expect(done.result!.status).toEqual('completed');

    const older = await client.request('tasks/get', { taskId: first });
    expect(older.result!.status).toEqual('completed');
    const future = await client.request('tasks/get', { taskId: taskHandleId(taskId, 3) });
    expect(future.error?.code).toEqual(-32602);
  });

  it('ends a task that asks a question as completed, carrying the pending question', async () => {
    fake.nextFinish = {
      envelope: { outcome: 'needs_input', summary: 'Need a choice.', question: { text: 'A or B?', options: ['A', 'B'], requires_human: false }, changed_files: [], open_questions: [] },
      text: 'A or B?'
    };
    const handle = await delegate();
    await client.request('tasks/get', { taskId: handle });
    const done = await client.request('tasks/get', { taskId: handle });
    expect(done.result!.status).toEqual('completed');
    const result = done.result!.result as ToolResult;
    expect(result.structuredContent.status).toEqual('needs_input');
    expect(result.structuredContent.pending?.text).toEqual('A or B?');
  });

  it('tasks/cancel stops a running task and later polls report cancelled', async () => {
    fake.nextScript = ['running'];
    const handle = await delegate();
    const taskId = manusTaskId(handle);
    const cancelled = await client.request('tasks/cancel', { taskId: handle });
    expect(cancelled.error).toEqual(undefined);
    expect(cancelled.result!.resultType).toEqual('complete');
    expect(fake.requests.some((request) => request.pathname === '/v2/task.stop' && request.body?.task_id === taskId)).toEqual(true);

    const after1 = await client.request('tasks/get', { taskId: handle });
    expect(after1.result!.status).toEqual('cancelled');
    expect(after1.result!.statusMessage).toEqual('Stopped on request.');
  });

  it('reports unknown handles as -32602 and transient API failures as -32603', async () => {
    expect((await client.request('tasks/get', { taskId: 'manus-nope-1' })).error?.code).toEqual(-32602);
    expect((await client.request('tasks/get', { taskId: 'garbage' })).error?.code).toEqual(-32602);
    expect((await client.request('tasks/cancel', { taskId: 'manus-nope-1' })).error?.code).toEqual(-32602);

    const handle = await delegate();
    fake.nextDetailError = 503;
    fake.nextDetailErrorRepeats = 4;
    const failed = await client.request('tasks/get', { taskId: handle });
    expect(failed.error?.code).toEqual(-32603);
    expect(failed.error?.message ?? '').toInclude('injected failure');
    const recovered = await client.request('tasks/get', { taskId: handle });
    expect(recovered.result!.status).toEqual('working');
  });

  it('treats not_found as transient right after the turn started, then as a lost task', async () => {
    const handle = await delegate();
    fake.tasks.delete(manusTaskId(handle));
    const starting = await client.request('tasks/get', { taskId: handle });
    expect(starting.result!.status).toEqual('working');
    expect(starting.result!.statusMessage).toEqual('starting');

    timers.advance(31000);
    const lost = await client.request('tasks/get', { taskId: handle });
    expect(lost.result!.status).toEqual('failed');
    expect((lost.result!.error as { message: string }).message).toEqual('The task no longer exists in Manus.');
  });

  it('serves the synchronous result when the request carries no tasks extension', async () => {
    const response = await client.request('tools/call', { name: 'manus_delegate', arguments: { prompt: 'Say OK', target: 'sandbox', wait_seconds: 0 } }, false);
    expect(response.result!.resultType).toEqual('complete');
    expect((response.result!.structuredContent as { status: string }).status).toEqual('running');
  });

  it('kept the server free of out-of-band errors', () => {
    expect(serverErrors).toEqual([]);
  });
});

describe('mcp/tasks with parallel writers', () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-tasks-race-'));
  });
  after(() => rm(root, { recursive: true, force: true }));

  /** A context whose client hands the next request to an endpoint in `hooks` to that hook, once. */
  function hookedContext(fake: FakeManus) {
    const hooks = new Map<string, (forward: () => Promise<Response>) => Promise<Response>>();
    const ctx: BridgeContext = {
      config: defaultConfig(),
      paths: resolvePaths({ MANUS_MCP_ROOT: root }),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        fetch(input, init) {
          const { pathname } = new URL(input instanceof Request ? input.url : String(input));
          const hook = hooks.get(pathname);
          if (!hook) return fake.fetch(input, init);
          hooks.delete(pathname);
          return hook(() => fake.fetch(input, init));
        }
      }),
      env: {},
      clientName: 'claude',
      clientVersion: null,
      clientLabel: 'Claude',
      timers: fakeTimers()
    };
    return { ctx, hooks };
  }

  it('keeps a turn a reply opened while tasks/get read the task', async () => {
    const fake = new FakeManus();
    const { ctx, hooks } = hookedContext(fake);
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    fake.script(first.task_id, ['running']);
    hooks.set('/v2/task.detail', async (forward) => {
      const response = await forward();
      await replyToTask(ctx, { task_id: first.task_id, message: 'Third turn' }, { waitSeconds: 0 });
      return response;
    });

    expect((await getTaskState(ctx, taskHandleId(first.task_id, 2))).status).toEqual('working');
    const turn = currentTurn(await readTaskRecord(first.task_dir));
    expect(turn.n).toEqual(3);
    expect(turn.seen_running).toEqual(false);
  });

  it('answers working when a reply opened a turn before tasks/get synced the previous one', async () => {
    const fake = new FakeManus();
    const { ctx, hooks } = hookedContext(fake);
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    const handle = taskHandleId(first.task_id, 2);
    fake.script(first.task_id, ['running']);
    expect((await getTaskState(ctx, handle)).status).toEqual('working');
    fake.script(first.task_id, ['stopped']);
    hooks.set('/v2/task.detail', async (forward) => {
      const response = await forward();
      await replyToTask(ctx, { task_id: first.task_id, message: 'Third turn' }, { waitSeconds: 0 });
      return response;
    });

    expect((await getTaskState(ctx, handle)).status).toEqual('working');
  });

  it('reports a broken task.json instead of hiding it behind the optional seen_running write', async () => {
    const fake = new FakeManus();
    const { ctx, hooks } = hookedContext(fake);
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    fake.script(first.task_id, ['running']);
    hooks.set('/v2/task.detail', async (forward) => {
      const response = await forward();
      await writeFile(path.join(first.task_dir, TASK_FILES.record), '{');
      return response;
    });

    await expect(getTaskState(ctx, taskHandleId(first.task_id, 2))).toBeRejected();
  });

  it('answers instead of failing when another sync holds a task', async () => {
    const fake = new FakeManus();
    const { ctx } = hookedContext(fake);
    const replied = await createDelegation(ctx, { prompt: 'Reply to me', target: 'sandbox' }, { waitSeconds: 600 });
    const polled = await createDelegation(ctx, { prompt: 'Poll me', target: 'sandbox' }, { waitSeconds: 600 });
    fake.nextScript = ['running', 'running'];
    const free = await createDelegation(ctx, { prompt: 'Not locked', target: 'sandbox' }, { waitSeconds: 0 });
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', '# Report')] };
    // Its sync downloads, then cannot write: another call keeps its record lock.
    const written = await createDelegation(ctx, { prompt: 'Cannot write', target: 'sandbox' }, { waitSeconds: 0 });
    const releases: Array<() => void> = [];
    const hold = (lock: typeof withTaskLock) => async (result: { task_dir: string }) => lock(ctx.paths, (await readTaskRecord(result.task_dir)).short_id, () => new Promise<void>((resolve) => {
      releases.push(resolve);
    }));
    const held = Promise.all([...[replied, polled].map(hold(withSyncLock)), hold(withTaskLock)(written)]);

    const [reply, waited, state] = await Promise.all([
      replyToTask(ctx, { task_id: replied.task_id, message: 'Second turn' }, { waitSeconds: 0 }),
      waitForTasks(ctx, [polled.task_id, free.task_id, written.task_id], 'all', { waitSeconds: 0 }),
      getTaskState(ctx, taskHandleId(polled.task_id, 1))
    ]);
    const report = path.join(written.task_dir, 'outputs', 'report.md');
    const leftAfterTimeout = existsSync(report);
    for (let i = 0, len = releases.length; i < len; i++) releases[i]();
    await held;

    // The reply reached Manus once and is answered from a read-only look.
    expect(fake.requests.filter((request) => request.pathname === '/v2/task.sendMessage').length).toEqual(1);
    expect(reply.status).toEqual('running');
    expect(reply.notes.some((note) => note.startsWith('Another mcp-manus call is syncing this task'))).toEqual(true);
    // One locked task does not cost manus_wait the others.
    expect(waited.map((result) => result.task_id)).toEqual([polled.task_id, free.task_id, written.task_id]);
    expect(waited[0].notes.some((note) => note.startsWith('Another mcp-manus call is syncing this task'))).toEqual(true);
    expect(waited[1].status).toEqual('running');
    // A settled read-only answer has no result.json of its own round to point at.
    const digests = await digestTasks(waited);
    expect(digests.results[0].status).toEqual('completed');
    expect(digests.results[0].result_path).toEqual(null);
    expect(state.status).toEqual('working');
    // The file the blocked write could not list was removed, so the next sync downloads it in place.
    expect(leftAfterTimeout).toEqual(false);
    expect((await getTask(ctx, written.task_id, 'summary')).artifacts[0].local_path).toEqual(report);
  }).timeout(30000);

  it('stops the task under the lock in tasks/cancel', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running'];
    const { ctx, hooks } = hookedContext(fake);
    const started = await createDelegation(ctx, { prompt: 'Long job', target: 'sandbox' }, { waitSeconds: 0 });
    const lockFile = path.join(locksDir(ctx.paths), `${(await readTaskRecord(started.task_dir)).short_id}.lock`);
    let lockedStop = false;
    hooks.set('/v2/task.stop', (forward) => {
      lockedStop = existsSync(lockFile);
      return forward();
    });

    await cancelTask(ctx, taskHandleId(started.task_id, 1));
    expect(lockedStop).toEqual(true);
    expect(currentTurn(await readTaskRecord(started.task_dir)).cancelled_at).not.toEqual(null);
  });
});
