import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { ManusClient } from 'manus-api';
import { DEFAULT_ENVELOPE, FakeManus, fakeTimers } from '../../test/fake-manus';
import { defaultConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import { BridgeError, createDelegation, getTask, replyToTask, SKIP_ACTION_MESSAGE, stopTask, confirmTask, waitForTasks } from './delegate';
import type { BridgeContext } from './delegate';
import { TASK_FILES } from '../records/layout';

const DEVICE_ID = '8106ee70-0000-0000-0000-000000000000';

function createContext(root: string, fake: FakeManus, options: { deviceId?: string | null, maxChars?: number } = {}): BridgeContext {
  const config = defaultConfig();
  config.device_id = options.deviceId === undefined ? DEVICE_ID : options.deviceId;
  if (options.maxChars) config.limits.max_return_chars = options.maxChars;
  return {
    config,
    paths: resolvePaths({ MANUS_MCP_ROOT: root }),
    client: new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch }),
    env: {},
    clientName: 'claude',
    clientVersion: '2.1.311',
    clientLabel: 'Claude',
    timers: fakeTimers()
  };
}

async function rejects(promise: Promise<unknown>, fragment: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeA(BridgeError);
    expect((error as BridgeError).message).toInclude(fragment);
    return;
  }
  throw new Error(`expected rejection containing "${fragment}"`);
}

describe('bridge/delegate', () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-bridge-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates a sandbox task with the envelope schema and waits for completion', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const result = await createDelegation(ctx, { prompt: 'Say OK\nSecond line', target: 'sandbox' }, { waitSeconds: 600 });

    expect(result.status).toEqual('completed');
    expect(result.summary).toEqual('Finished.');
    expect(result.target).toEqual('sandbox');
    expect(result.working_directory).toEqual(null);
    expect(result.agent_profile).toEqual('standard');
    expect(result.task_url).toEqual(`https://manus.im/app/${result.task_id}`);

    const create = fake.requests.find((request) => request.pathname === '/v2/task.create')!;
    expect(create.body!.title).toEqual('[Claude] Say OK');
    expect(create.body!.execution_environment).toEqual({ kind: 'sandbox' });
    expect(create.body!.interactive_mode).toEqual(true);
    expect((create.body!.structured_output_schema as { required: string[] }).required).toInclude('outcome');

    const record = JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.record), 'utf8')) as { task_id: string, status: string, client: { name: string } };
    expect(record.task_id).toEqual(result.task_id);
    expect(record.status).toEqual('completed');
    expect(record.client.name).toEqual('claude');
    expect((await readFile(path.join(result.task_dir, TASK_FILES.report), 'utf8')).startsWith('# Say OK')).toEqual(true);
    expect((await stat(path.join(result.task_dir, TASK_FILES.transcript))).isFile()).toEqual(true);
    expect(JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.result), 'utf8'))).toEqual(DEFAULT_ENVELOPE);
  });

  it('runs local tasks on the configured device inside a per-task workspace', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const result = await createDelegation(ctx, { prompt: 'Touch a file', title: 'Local run' }, { waitSeconds: 0 });

    expect(result.status).toEqual('running');
    expect(result.working_directory).toEqual(path.join(result.task_dir, TASK_FILES.workspace));
    expect((await stat(result.working_directory!)).isDirectory()).toEqual(true);
    const create = fake.requests.find((request) => request.pathname === '/v2/task.create')!;
    expect(create.body!.execution_environment).toEqual({ kind: 'device', device_id: DEVICE_ID, working_directory: await realpath(result.working_directory!) });
  });

  it('sends caller directories to Manus as real paths', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const result = await createDelegation(ctx, { prompt: 'Work here', working_directory: root }, { waitSeconds: 0 });
    const real = await realpath(root);
    expect(result.working_directory).toEqual(real);
    const create = fake.requests.find((request) => request.pathname === '/v2/task.create')!;
    expect((create.body!.execution_environment as { working_directory: string }).working_directory).toEqual(real);
  });

  it('rejects invalid parameter combinations before calling the API', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    await rejects(createDelegation(ctx, { prompt: 'x', target: 'sandbox', working_directory: root }, { waitSeconds: 0 }), 'Sandbox tasks cannot use');
    await rejects(createDelegation(ctx, { prompt: 'x', isolation: 'worktree' }, { waitSeconds: 0 }), 'worktree');
    await rejects(createDelegation(ctx, { prompt: 'x', agent_profile: 'lite', effort: 'high' }, { waitSeconds: 0 }), 'only applies to the "max" profile');
    await rejects(createDelegation(ctx, { prompt: 'x', working_directory: 'relative/dir' }, { waitSeconds: 0 }), 'absolute path');
    await rejects(createDelegation(ctx, { prompt: 'x', working_directory: path.join(root, 'missing') }, { waitSeconds: 0 }), 'does not exist');
    const deep = { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'object', properties: { d: { type: 'array', items: { type: 'string' } } } } } } } } } };
    await rejects(createDelegation(ctx, { prompt: 'x', target: 'sandbox', output_schema: deep }, { waitSeconds: 0 }), 'nests 5 levels');
    await rejects(createDelegation(createContext(root, fake, { deviceId: null }), { prompt: 'x' }, { waitSeconds: 0 }), 'No device_id');
    expect(fake.requests.length).toEqual(0);
  });

  it('surfaces a question from the envelope as needs_input and re-arms the schema on reply', async () => {
    const fake = new FakeManus();
    fake.nextFinish = {
      envelope: { outcome: 'needs_input', summary: 'Need a choice.', question: { text: 'PDF or DOCX?', options: ['PDF', 'DOCX'], requires_human: false }, changed_files: [], open_questions: [] },
      text: 'Which format?'
    };
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'Export', target: 'sandbox', output_schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } }, { waitSeconds: 600 });
    expect(first.status).toEqual('needs_input');
    expect(first.pending).toEqual({ event_id: null, kind: 'question', requires_human: false, text: 'PDF or DOCX?', options: ['PDF', 'DOCX'], input_schema: null });

    fake.finishWith(first.task_id, { ...DEFAULT_ENVELOPE, result: { ok: true } });
    const second = await replyToTask(ctx, { task_id: first.task_id, message: 'PDF' }, { waitSeconds: 600 });
    expect(second.status).toEqual('completed');
    expect(second.result).toEqual({ ok: true });

    const send = fake.requests.find((request) => request.pathname === '/v2/task.sendMessage')!;
    const schema = send.body!.structured_output_schema as { properties: Record<string, unknown>, required: string[] };
    expect(schema.required).toInclude('result');
    expect(schema.properties.result).toEqual({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false });
    // The stale `stopped` right after sendMessage must not end the wait (P0 T11).
    expect(fake.state(first.task_id).detailCalls).toBeGreaterThanOrEqual(3);
  });

  it('stops a running task and reports it as stopped', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running', 'running', 'running'];
    const ctx = createContext(root, fake);
    const started = await createDelegation(ctx, { prompt: 'Long job', target: 'sandbox' }, { waitSeconds: 0 });
    expect(started.status).toEqual('running');
    const stopped = await stopTask(ctx, started.task_id);
    expect(stopped.status).toEqual('stopped');
    expect(stopped.next).toInclude('manus_reply');
  });

  it('rejects by sending the skip message and approves through confirmAction', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const started = await createDelegation(ctx, { prompt: 'Email it', target: 'sandbox' }, { waitSeconds: 600 });

    const rejected = await confirmTask(ctx, { task_id: started.task_id, event_id: 'evt-confirm', decision: 'reject' }, { waitSeconds: 600 });
    expect(rejected.status).toEqual('completed');
    const send = fake.requests.findLast((request) => request.pathname === '/v2/task.sendMessage')!;
    expect((send.body!.message as { content: string }).content).toEqual(SKIP_ACTION_MESSAGE);

    const approved = await confirmTask(ctx, { task_id: started.task_id, event_id: 'evt-confirm', decision: 'approve', input: { accept: true } }, { waitSeconds: 600 });
    expect(approved.status).toEqual('completed');
    const confirm = fake.requests.find((request) => request.pathname === '/v2/task.confirmAction')!;
    expect(confirm.body).toEqual({ task_id: started.task_id, event_id: 'evt-confirm', input: { accept: true } });
  });

  it('waits for several tasks and returns as soon as one settles in any mode', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    fake.nextScript = ['running', 'running', 'running', 'running', 'running', 'running'];
    const slow = await createDelegation(ctx, { prompt: 'slow', target: 'sandbox' }, { waitSeconds: 0 });
    fake.nextScript = ['running', 'stopped'];
    const quick = await createDelegation(ctx, { prompt: 'quick', target: 'sandbox' }, { waitSeconds: 0 });

    const results = await waitForTasks(ctx, [slow.task_id, quick.task_id], 'any', { waitSeconds: 600 });
    expect(results.map((result) => result.status)).toEqual(['running', 'completed']);
    expect(results[1].task_id).toEqual(quick.task_id);
  });

  it('reads a task back and fails clearly for unknown ids', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const created = await createDelegation(ctx, { prompt: 'Read me', target: 'sandbox' }, { waitSeconds: 600 });
    const full = await getTask(ctx, created.task_id, 'full');
    expect(full.status).toEqual('completed');
    expect(full.summary).toInclude('Done.');
    await rejects(getTask(ctx, 'UNKNOWN', 'summary'), 'No local record');
  });

  it('caps the serialized result by shortening the summary', async () => {
    const fake = new FakeManus();
    fake.nextFinish = { envelope: { ...DEFAULT_ENVELOPE, summary: 'x'.repeat(5000) }, text: 'long' };
    const ctx = createContext(root, fake, { maxChars: 1500 });
    const result = await createDelegation(ctx, { prompt: 'Long summary', target: 'sandbox' }, { waitSeconds: 600 });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(1500);
    expect(result.summary).toInclude('[truncated');
  });
});
