import { execFile as execFileCb } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { ManusClient } from 'manus-api';
import { DEFAULT_ENVELOPE, FakeManus, fakeTimers } from '../../test/fake-manus';
import { defaultConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import { BridgeError, createDelegation, digestTask, digestTasks, downloadTask, getTask, replyToTask, SKIP_ACTION_MESSAGE, stopTask, confirmTask, waitForTasks } from './delegate';
import type { BridgeContext } from './delegate';
import { TASK_FILES } from '../records/layout';

const DEVICE_ID = '8106ee70-0000-0000-0000-000000000000';
const execFile = promisify(execFileCb);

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
    expect(result.credits).toBeA(Number);

    const create = fake.requests.find((request) => request.pathname === '/v2/task.create')!;
    expect(create.body!.title).toEqual('[Claude] Say OK');
    expect(create.body!.execution_environment).toEqual({ kind: 'sandbox' });
    expect(create.body!.interactive_mode).toEqual(true);
    expect((create.body!.structured_output_schema as { required: string[] }).required).toInclude('outcome');

    const record = JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.record), 'utf8')) as { task_id: string, status: string, credits: number | null, client: { name: string } };
    expect(record.task_id).toEqual(result.task_id);
    expect(record.credits).toEqual(result.credits);
    expect(record.status).toEqual('completed');
    expect(record.client.name).toEqual('claude');
    expect((await readFile(path.join(result.task_dir, TASK_FILES.report), 'utf8')).startsWith('# Say OK')).toEqual(true);
    expect((await stat(path.join(result.task_dir, TASK_FILES.transcript))).isFile()).toEqual(true);
    expect(JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.result), 'utf8'))).toEqual({ ...result, summary: 'Finished.\n\n---\n\nDone.' });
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

  it('runs isolation=worktree in a git worktree on a manus/<id> branch and audits the creation', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const repo = path.join(root, 'repo');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    const git = (...args: string[]) => execFile('git', ['-C', repo, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await writeFile(path.join(repo, 'src', 'a.txt'), 'a\n');
    await git('add', '.');
    await git('commit', '-q', '-m', 'init');

    const result = await createDelegation(ctx, { prompt: 'Refactor', working_directory: path.join(repo, 'src'), isolation: 'worktree' }, { waitSeconds: 0 });
    const worktree = path.join(result.task_dir, TASK_FILES.worktree);
    expect(result.working_directory).toEqual(worktree);
    expect(await readFile(path.join(worktree, 'src', 'a.txt'), 'utf8')).toEqual('a\n');
    const create = fake.requests.find((request) => request.pathname === '/v2/task.create')!;
    expect((create.body!.execution_environment as { working_directory: string }).working_directory).toEqual(await realpath(worktree));
    const record = JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.record), 'utf8')) as { isolation: string, working_directory: string | null, worktree: { repo: string, branch: string } };
    expect(record.isolation).toEqual('worktree');
    expect(record.working_directory).toEqual(null);
    expect(record.worktree).toEqual({ repo: await realpath(repo), branch: `manus/${path.basename(result.task_dir).split('_').at(-1)}` });

    const auditFiles = await readdir(path.join(root, '.bridge', 'audit'));
    const audit = (await readFile(path.join(root, '.bridge', 'audit', auditFiles[0]), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { action: string, task_id: string, title: string });
    expect(audit.at(-1)).toEqual({ ...audit.at(-1), action: 'task.create', task_id: result.task_id, title: 'Refactor' });
    await rejects(createDelegation(ctx, { prompt: 'x', working_directory: root, isolation: 'worktree' }, { waitSeconds: 0 }), 'inside a git repository');
  });

  it('attaches defaults.attachments and the rules files from the working directory or repository root on their own', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const rules = path.join(root, 'rules.md');
    await writeFile(rules, 'rules\n');
    ctx.config.defaults.attachments = [rules];
    const repo = path.join(root, 'repo-manus');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await execFile('git', ['-C', repo, 'init', '-q', '-b', 'main'], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    await writeFile(path.join(repo, 'MANUS.md'), 'repo rules\n');
    await writeFile(path.join(repo, 'src', 'AGENTS.md'), 'agents\n');
    await writeFile(path.join(repo, 'CLAUDE.md'), 'claude only\n');

    const result = await createDelegation(ctx, { prompt: 'Do it', working_directory: path.join(repo, 'src'), attachments: [rules] }, { waitSeconds: 0 });
    const create = fake.requests.find((request) => request.pathname === '/v2/task.create')!;
    const content = (create.body!.message as { content: Array<{ type: string, text?: string, filename?: string }> }).content;
    expect(content[0].text).toEqual(`Do it\n\nAttached files on this Mac (read them from these paths):\n- ${await realpath(rules)}\n- ${await realpath(path.join(repo, 'MANUS.md'))}\n- ${await realpath(path.join(repo, 'src', 'AGENTS.md'))}`);
    expect(content.slice(1).map((part) => part.filename)).toEqual(['rules.md', 'MANUS.md', 'AGENTS.md']);
    const record = JSON.parse(await readFile(path.join(result.task_dir, TASK_FILES.record), 'utf8')) as { attachments: Array<{ path: string, source?: string }> };
    // The call listed rules.md itself, so it is not counted as a default; MANUS.md came from the repository root.
    expect(record.attachments.map((attachment) => attachment.source ?? 'call')).toEqual(['call', 'rules', 'rules']);
    expect(result.notes).toEqual([`Attached automatically: MANUS.md (${await realpath(repo)}), AGENTS.md (${await realpath(path.join(repo, 'src'))}).`]);

    const sandbox = await createDelegation(ctx, { prompt: 'Cloud', target: 'sandbox' }, { waitSeconds: 0 });
    expect(sandbox.notes).toEqual(['Attached automatically: rules.md (defaults.attachments).']);
    expect(fake.uploads.size).toEqual(4);
    ctx.config.defaults.attachments = [path.join(root, 'missing.md')];
    await rejects(createDelegation(ctx, { prompt: 'x', target: 'sandbox' }, { waitSeconds: 0 }), 'defaults.attachments[0] does not exist');
  });

  it('rejects invalid parameter combinations before calling the API', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    await rejects(createDelegation(ctx, { prompt: 'x', target: 'sandbox', working_directory: root }, { waitSeconds: 0 }), 'Sandbox tasks cannot use');
    await rejects(createDelegation(ctx, { prompt: 'x', isolation: 'worktree' }, { waitSeconds: 0 }), 'needs target=local and a working_directory');
    await rejects(createDelegation(ctx, { prompt: 'x', target: 'sandbox', isolation: 'worktree' }, { waitSeconds: 0 }), 'needs target=local');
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

  it('digests each round and overwrites result.json with the latest one', async () => {
    const fake = new FakeManus();
    const question = `Which of these ${'very long '.repeat(80)}formats?`;
    fake.nextFinish = {
      envelope: { outcome: 'needs_input', summary: 's'.repeat(800), question: { text: question, options: ['PDF', 'DOCX'], requires_human: true }, changed_files: [], open_questions: [] },
      text: 'Which format?'
    };
    const ctx = createContext(root, fake);
    const outputSchema = {
      type: 'object',
      properties: {
        findings: { type: 'array', items: { type: 'object', properties: { severity: { type: 'string', enum: ['high', 'low'] }, text: { type: 'string' } }, required: ['severity', 'text'], additionalProperties: false } },
        unverified: { type: 'array', items: { type: 'string' } },
        verdict: { type: 'string' }
      },
      required: ['findings', 'unverified', 'verdict'],
      additionalProperties: false
    };
    const first = await createDelegation(ctx, { prompt: 'Review', title: 'Review it', target: 'sandbox', output_schema: outputSchema }, { waitSeconds: 600 });
    const resultPath = path.join(first.task_dir, TASK_FILES.result);

    const asked = await digestTask(first);
    expect(asked.status).toEqual('needs_input');
    expect(asked.pending!.text).toEqual(question);
    expect(asked.pending!.options).toEqual(['PDF', 'DOCX']);
    expect(asked.summary).toEqual(`${'s'.repeat(500)}…[truncated; full text in result_path]`);
    expect(asked.result_counts).toEqual(null);
    expect(asked.result_path).toEqual(resultPath);
    expect((JSON.parse(await readFile(resultPath, 'utf8')) as { status: string }).status).toEqual('needs_input');

    fake.finishWith(first.task_id, {
      ...DEFAULT_ENVELOPE,
      changed_files: ['a.ts', 'b.ts'],
      result: { findings: [{ severity: 'high', text: '1' }, { severity: 'low', text: '2' }, { severity: 'high', text: '3' }], unverified: ['x'], verdict: 'fix' }
    });
    const second = await replyToTask(ctx, { task_id: first.task_id, message: 'PDF' }, { waitSeconds: 600 });
    expect(await digestTask(second)).toEqual({
      task_id: first.task_id,
      title: 'Review it',
      status: 'completed',
      task_url: first.task_url,
      summary: 'Finished.',
      pending: null,
      result_counts: { findings: { count: 3, by: { severity: { high: 2, low: 1 } } }, unverified: { count: 1 } },
      changed_file_count: 2,
      artifact_count: 0,
      notes: [],
      result_path: resultPath
    });
    const stored = JSON.parse(await readFile(resultPath, 'utf8')) as { status: string, result: unknown, changed_files: string[] };
    expect(stored.status).toEqual('completed');
    expect(stored.changed_files).toEqual(['a.ts', 'b.ts']);
    expect(stored.result).toEqual(second.result);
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
    const digests = await digestTasks(results);
    expect(digests.settled).toEqual([quick.task_id]);
    expect(digests.results.map((digest) => [digest.task_id, digest.status, digest.result_path])).toEqual([
      [slow.task_id, 'running', null],
      [quick.task_id, 'completed', path.join(quick.task_dir, TASK_FILES.result)]
    ]);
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

  it('uploads attachments for every target and also lists their paths for local tasks', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const file = path.join(root, 'notes.txt');
    await writeFile(file, 'hi');
    const realFile = await realpath(file);

    const sandbox = await createDelegation(ctx, { prompt: 'Read it', target: 'sandbox', attachments: [file] }, { waitSeconds: 600 });
    const create = fake.requests.findLast((request) => request.pathname === '/v2/task.create')!;
    expect((create.body!.message as { content: unknown }).content).toEqual([{ type: 'text', text: 'Read it' }, { type: 'file', file_id: 'file-1', filename: 'notes.txt' }]);
    const record = JSON.parse(await readFile(path.join(sandbox.task_dir, TASK_FILES.record), 'utf8')) as { attachments: unknown };
    expect(record.attachments).toEqual([{ path: realFile, file_id: 'file-1', bytes: 2 }]);

    const localTask = await createDelegation(ctx, { prompt: 'Read it', target: 'local', attachments: [file] }, { waitSeconds: 600 });
    const local = fake.requests.findLast((request) => request.pathname === '/v2/task.create')!;
    expect((local.body!.message as { content: unknown }).content).toEqual([
      { type: 'text', text: `Read it\n\nAttached files on this Mac (read them from these paths):\n- ${realFile}` },
      { type: 'file', file_id: 'file-2', filename: 'notes.txt' }
    ]);
    const localRecord = JSON.parse(await readFile(path.join(localTask.task_dir, TASK_FILES.record), 'utf8')) as { attachments: unknown };
    expect(localRecord.attachments).toEqual([{ path: realFile, file_id: 'file-2', bytes: 2 }]);
    expect(fake.requests.filter((request) => request.pathname === '/v2/file.upload')).toHaveLength(2);

    await rejects(createDelegation(ctx, { prompt: 'x', target: 'sandbox', attachments: ['relative.txt'] }, { waitSeconds: 0 }), 'attachments[0] must be an absolute path');
  });

  it('downloads sandbox artifacts into outputs/ and fetches the rest with manus_download', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    ctx.config.limits.auto_download_max_mb = 1;
    const report = fake.artifact('report.md', '# Report');
    const data = fake.artifact('data.bin', new Uint8Array(2 * 1024 * 1024));
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [report, data] };

    const result = await createDelegation(ctx, { prompt: 'Make a report', target: 'sandbox' }, { waitSeconds: 600 });
    expect(result.status).toEqual('completed');
    expect(result.artifacts.map((artifact) => [artifact.name, artifact.local_path])).toEqual([
      ['report.md', path.join(result.task_dir, 'outputs', 'report.md')],
      ['data.bin', null]
    ]);
    expect(result.notes.some((note) => note.startsWith('data.bin was not downloaded'))).toEqual(true);
    expect(await readFile(path.join(result.task_dir, TASK_FILES.report), 'utf8')).toInclude('report.md: ');

    const dest = path.join(root, 'downloads');
    await mkdir(dest);
    const downloaded = await downloadTask(ctx, { task_id: result.task_id, dest_dir: dest, names: ['data.bin'] });
    // dest_dir is resolved like working_directory, so the recorded path is the real one.
    expect(downloaded.artifacts[1].local_path).toEqual(path.join(await realpath(dest), 'data.bin'));
    expect((await stat(path.join(dest, 'data.bin'))).size).toEqual(2 * 1024 * 1024);
    expect(downloaded.notes).toEqual([]);
  });

  it('caps the serialized result by shortening the summary', async () => {
    const fake = new FakeManus();
    fake.nextFinish = { envelope: { ...DEFAULT_ENVELOPE, summary: 'x'.repeat(5000) }, text: 'long' };
    const ctx = createContext(root, fake, { maxChars: 1500 });
    const result = await createDelegation(ctx, { prompt: 'Long summary', target: 'sandbox' }, { waitSeconds: 600 });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(1500);
    expect(result.summary).toInclude('[truncated');
  });

  it('reports a task that still shows waiting right after creation as running', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['waiting', 'running', 'stopped'];
    const result = await createDelegation(createContext(root, fake), { prompt: 'Just created', target: 'sandbox' }, { waitSeconds: 0 });
    expect(result.status).toEqual('running');
    expect(result.pending).toEqual(null);
  });

  it('reports a zero-wait reply as running while task.detail still shows the previous stop', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    expect(first.status).toEqual('completed');

    const reply = await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    expect(reply.status).toEqual('running');
    expect((await getTask(ctx, first.task_id, 'summary')).status).toEqual('running');
  });

  it('waits past the previous stop when waiting on a reply that was not seen running yet', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    const state = fake.tasks.get(first.task_id)!;
    state.statusScript = ['stopped', 'stopped', 'running', 'stopped'];
    state.detailCalls = 0;

    const [result] = await waitForTasks(ctx, [first.task_id], 'any', { waitSeconds: 600 });
    expect(result.status).toEqual('completed');
    expect(state.detailCalls).toEqual(4);
  });
});
