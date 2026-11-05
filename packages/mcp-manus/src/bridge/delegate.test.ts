import { execFile as execFileCb } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { wait } from 'foxts/wait';
import { ManusClient } from 'manus-api';
import { DEFAULT_ENVELOPE, FAKE_STORAGE, FakeManus, fakeTimers } from '../../test/fake-manus';
import { defaultConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import { BridgeError, createDelegation, deleteTask, digestTask, digestTasks, downloadTask, getTask, loadTask, replyToTask, SKIP_ACTION_MESSAGE, startReply, stopTask, confirmTask, SyncTimeoutError, syncTask, waitForTasks } from './delegate';
import type { BridgeContext } from './delegate';
import { locksDir, TASK_FILES } from '../records/layout';
import { currentTurn, LockTimeoutError, readTaskRecord, withTaskLock } from '../records/task-record';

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
    const cyclic = { type: 'object', properties: { a: { $ref: '#/$defs/node' } }, $defs: { node: { type: 'object', properties: { next: { $ref: '#/$defs/node' } } } } };
    await rejects(createDelegation(ctx, { prompt: 'x', target: 'sandbox', output_schema: cyclic }, { waitSeconds: 0 }), 'nests without limit');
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

  it('reports only the current turn, not an earlier turn\'s envelope', async () => {
    const fake = new FakeManus();
    fake.nextFinish = {
      envelope: { outcome: 'needs_input', summary: 'Need a choice.', question: { text: 'PDF or DOCX?', options: ['PDF', 'DOCX'], requires_human: false }, changed_files: ['a.ts'], open_questions: [] },
      text: 'Which format?'
    };
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'Export', target: 'sandbox' }, { waitSeconds: 600 });
    expect(first.status).toEqual('needs_input');

    fake.finishWith(first.task_id, null, 'Exported as PDF.');
    const second = await replyToTask(ctx, { task_id: first.task_id, message: 'PDF' }, { waitSeconds: 600 });
    expect(second.status).toEqual('completed');
    expect(second.summary).toEqual('Exported as PDF.');
    expect(second.pending).toEqual(null);
    expect(second.changed_files).toEqual([]);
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

  it('stops polling the other tasks once one task\'s wait fails', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    fake.nextScript = ['running'];
    const slow = await createDelegation(ctx, { prompt: 'slow', target: 'sandbox' }, { waitSeconds: 0 });
    const gone = await createDelegation(ctx, { prompt: 'gone', target: 'sandbox' }, { waitSeconds: 0 });
    fake.tasks.delete(gone.task_id);

    let failed = false;
    await waitForTasks(ctx, [slow.task_id, gone.task_id], 'all', { waitSeconds: 600 }).catch(() => {
      failed = true;
    });
    expect(failed).toEqual(true);
    const calls = fake.state(slow.task_id).detailCalls;
    await wait(50);
    expect(fake.state(slow.task_id).detailCalls - calls).toBeLessThanOrEqual(1);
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

  it('maps a later turn\'s artifact with a reused name to its own download', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', 'one')] };
    const first = await createDelegation(ctx, { prompt: 'Report', target: 'sandbox' }, { waitSeconds: 600 });
    await replyToTask(ctx, { task_id: first.task_id, message: 'Again' }, { waitSeconds: 0 });
    fake.finishWith(first.task_id, DEFAULT_ENVELOPE, 'Done.', [fake.artifact('report.md', 'two')]);
    fake.script(first.task_id, ['running', 'stopped'], 1);

    const [second] = await waitForTasks(ctx, [first.task_id], 'any', { waitSeconds: 600 });
    expect(second.artifacts[0].local_path).toEqual(path.join(first.task_dir, 'outputs', 'report-2.md'));
    expect(await readFile(second.artifacts[0].local_path!, 'utf8')).toEqual('two');
  });

  it('downloads the artifacts the current turn lists, even when its last message is not marked as the result', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('turn1.md', 'one')] };
    const first = await createDelegation(ctx, { prompt: 'Report', target: 'sandbox' }, { waitSeconds: 600 });
    expect(first.artifacts.map((artifact) => artifact.name)).toEqual(['turn1.md']);

    fake.state(first.task_id).finish = { envelope: null, text: 'Notes attached.', attachments: [fake.artifact('turn2.md', 'two')], unmarked: true };
    const second = await replyToTask(ctx, { task_id: first.task_id, message: 'Add notes' }, { waitSeconds: 600 });
    expect(second.artifacts.map((artifact) => artifact.name)).toEqual(['turn2.md']);
    expect(await readFile(second.artifacts[0].local_path!, 'utf8')).toEqual('two');
  });

  it('reads only the events from the newest one on disk, and all of them when Manus does not know it', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'Events', target: 'sandbox' }, { waitSeconds: 600 });
    const lists = () => {
      const starts: Array<string | null> = [];
      for (let i = 0, len = fake.requests.length; i < len; i++) {
        const { pathname, query } = fake.requests[i];
        if (pathname === '/v2/task.listMessages') starts.push('start_event_id' in query ? query.start_event_id : null);
      }
      return starts;
    };

    const before = lists().length;
    await getTask(ctx, first.task_id, 'summary');
    expect(lists().slice(before)).toEqual([fake.state(first.task_id).events.at(-1)!.id]);

    const unknown = fake.event('status_update', { status_update: { agent_status: 'stopped' } });
    await appendFile(path.join(first.task_dir, TASK_FILES.rawEvents), `${JSON.stringify(unknown)}\n`);
    const retried = lists().length;
    expect((await getTask(ctx, first.task_id, 'summary')).status).toEqual('completed');
    expect(lists().slice(retried)).toEqual([unknown.id, null]);
  });

  it('shows no earlier turn\'s answer on a running result read from disk', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    expect(first.summary).toEqual('Finished.');

    await startReply(ctx, { task_id: first.task_id, message: 'Second turn' });
    fake.script(first.task_id, ['running']);
    const [running] = await waitForTasks(ctx, [first.task_id], 'any', { waitSeconds: 0 });
    expect(running.status).toEqual('running');
    expect(running.summary).toEqual('Manus is running.');
    expect(running.changed_files).toEqual([]);
  });

  it('cuts manus_download off with the call\'s download signal', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('late.md', 'x')] };
    const first = await createDelegation(ctx, { prompt: 'Local files', target: 'local' }, { waitSeconds: 600 });
    const result = await syncTask(ctx, await loadTask(ctx, first.task_id), { fetchEvents: true, download: {}, downloadSignal: AbortSignal.abort() });
    expect(result.notes).toInclude('late.md was not downloaded within this call; call manus_download again.');
  });

  it('keeps a task lock timeout after the call\'s time ran out a lock timeout', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'Busy', target: 'sandbox' }, { waitSeconds: 600 });
    const loaded = await loadTask(ctx, first.task_id);
    const running = { ...fake.state(first.task_id).task, status: 'running' as const };
    await withTaskLock(ctx.paths, loaded.record.short_id, async () => {
      await expect(syncTask(ctx, loaded, { task: running, fetchEvents: false, lockWaitMs: 100, signal: AbortSignal.abort() })).toBeRejectedWith(LockTimeoutError);
    });
  });

  it('fails a sync that runs out of the call\'s time with a SyncTimeoutError naming the task', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    const first = await createDelegation(ctx, { prompt: 'Slow', target: 'sandbox' }, { waitSeconds: 600 });
    await expect(syncTask(ctx, await loadTask(ctx, first.task_id), { fetchEvents: true, signal: AbortSignal.abort() })).toBeRejectedWith(SyncTimeoutError, first.task_id);
  });

  it('counts the time spent before the wait, such as uploads, against wait_seconds', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running', 'running', 'running', 'running', 'running', 'running', 'running', 'running', 'running', 'running', 'running'];
    const timers = fakeTimers();
    const client = new ManusClient({
      getApiKey: () => 'test-key',
      fetch(input, init) {
        if ((input instanceof Request ? input.url : String(input)).endsWith('/v2/task.create')) timers.advance(595000);
        return fake.fetch(input, init);
      }
    });
    const ctx = { ...createContext(root, fake), timers, client };
    const result = await createDelegation(ctx, { prompt: 'Slow start', target: 'sandbox' }, { waitSeconds: 600 });
    expect(result.status).toEqual('running');
    expect(timers.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(5000);
  });

  it('leaves artifacts to the next sync once the call is past its deadline and the download grace', async () => {
    const fake = new FakeManus();
    const timers = fakeTimers();
    let jumpOn = '/v2/task.create';
    const client = new ManusClient({
      getApiKey: () => 'test-key',
      fetch(input, init) {
        if (new URL(input instanceof Request ? input.url : String(input)).pathname === jumpOn) {
          jumpOn = '';
          timers.advance(40000);
        }
        return fake.fetch(input, init);
      }
    });
    const ctx = { ...createContext(root, fake), timers, client };
    const late = 'report.md was not downloaded within this call; manus_get downloads it.';

    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', 'one')] };
    const created = await createDelegation(ctx, { prompt: 'Slow create', target: 'sandbox' }, { waitSeconds: 1 });
    expect(created.status).toEqual('completed');
    expect(created.artifacts[0].local_path).toEqual(null);
    expect(created.notes).toInclude(late);

    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', 'two')] };
    const running = await createDelegation(ctx, { prompt: 'Slow wait', target: 'sandbox' }, { waitSeconds: 0 });
    jumpOn = '/v2/task.detail';
    const [waited] = await waitForTasks(ctx, [running.task_id], 'any', { waitSeconds: 1 });
    expect(waited.status).toEqual('completed');
    expect(waited.artifacts[0].local_path).toEqual(null);
    expect(waited.notes).toInclude(late);
  });

  it('downloads after a CLI wait longer than the timer limit', async () => {
    const fake = new FakeManus();
    const ctx = createContext(root, fake);
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', '# Report')] };
    const result = await createDelegation(ctx, { prompt: 'Long CLI wait', target: 'sandbox' }, { waitSeconds: 4_300_000 });
    expect(result.artifacts[0].local_path).toEqual(path.join(result.task_dir, 'outputs', 'report.md'));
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
    fake.finishWith(first.task_id, { ...DEFAULT_ENVELOPE, summary: 'Turn two.' });
    fake.script(first.task_id, ['stopped', 'stopped', 'running', 'stopped'], 3);

    const [result] = await waitForTasks(ctx, [first.task_id], 'any', { waitSeconds: 600 });
    expect(result.status).toEqual('completed');
    expect(result.summary).toInclude('Turn two.');
    expect(fake.state(first.task_id).detailCalls).toEqual(4);
  });

  it('counts the stale grace from the turn start, not from the start of a late wait', async () => {
    const fake = new FakeManus();
    const timers = fakeTimers();
    const ctx = { ...createContext(root, fake), timers };
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    fake.finishWith(first.task_id, { ...DEFAULT_ENVELOPE, summary: 'Turn two.' });
    // The first read is the stale stop; the turn then finished without ever being seen running.
    fake.script(first.task_id, ['stopped'], 1);
    timers.advance(80000);

    const [result] = await waitForTasks(ctx, [first.task_id], 'any', { waitSeconds: 600 });
    expect(result.status).toEqual('completed');
    expect(result.summary).toInclude('Turn two.');
    expect(fake.state(first.task_id).detailCalls).toEqual(2);
  });

  it('syncs a fresh read, not the last poll, when the wait ends without settling', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running', 'stopped'];
    const ctx = createContext(root, fake);
    const result = await createDelegation(ctx, { prompt: 'Short wait', target: 'sandbox' }, { waitSeconds: 1 });
    // Two polls inside the second, then the read at sync time finds the task done.
    expect(result.status).toEqual('completed');
    expect(fake.state(result.task_id).detailCalls).toEqual(3);
  });

  it('sends a reply under the task lock and keeps what another reply wrote while it uploaded', async () => {
    const fake = new FakeManus();
    const paths = resolvePaths({ MANUS_MCP_ROOT: root });
    const fileA = path.join(root, 'reply-a.txt');
    const fileB = path.join(root, 'reply-b.txt');
    await writeFile(fileA, 'a');
    await writeFile(fileB, 'b');
    let lockFile = '';
    const lockedSends: boolean[] = [];
    let onUpload: (() => Promise<void>) | undefined;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          const { pathname } = new URL(input instanceof Request ? input.url : String(input));
          if (pathname === '/v2/task.sendMessage') lockedSends.push(existsSync(lockFile));
          if (onUpload && pathname === '/v2/file.upload') {
            const run = onUpload;
            onUpload = undefined;
            await run();
          }
          return fake.fetch(input, init);
        }
      })
    };
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    lockFile = path.join(locksDir(paths), `${(await readTaskRecord(first.task_dir)).short_id}.lock`);
    // Reply B runs to the end while reply A uploads its file, before A takes the lock.
    onUpload = async () => {
      await replyToTask(ctx, { task_id: first.task_id, message: 'Reply B', attachments: [fileB] }, { waitSeconds: 0 });
    };

    await replyToTask(ctx, { task_id: first.task_id, message: 'Reply A', attachments: [fileA] }, { waitSeconds: 0 });
    expect(lockedSends).toEqual([true, true]);
    const record = await readTaskRecord(first.task_dir);
    expect(currentTurn(record).n).toEqual(3);
    expect(record.attachments.map((attachment) => path.basename(attachment.path))).toEqual(['reply-b.txt', 'reply-a.txt']);
  });

  it('downloads artifacts without holding the task lock', async () => {
    const fake = new FakeManus();
    const paths = resolvePaths({ MANUS_MCP_ROOT: root });
    let lockFile = '';
    const lockedDownloads: boolean[] = [];
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        fetch(input, init) {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.origin === FAKE_STORAGE && url.pathname.startsWith('/artifacts/')) lockedDownloads.push(existsSync(lockFile));
          return fake.fetch(input, init);
        }
      })
    };
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', '# Report')] };
    const started = await createDelegation(ctx, { prompt: 'Make a report', target: 'sandbox' }, { waitSeconds: 0 });
    lockFile = path.join(locksDir(paths), `${(await readTaskRecord(started.task_dir)).short_id}.lock`);

    const result = await getTask(ctx, started.task_id, 'summary');
    expect(result.status).toEqual('completed');
    expect(result.artifacts[0].local_path).toEqual(path.join(started.task_dir, 'outputs', 'report.md'));
    expect(lockedDownloads).toEqual([false]);
  });

  it('runs one sync at a time, so concurrent syncs download an artifact once', async () => {
    const fake = new FakeManus();
    let downloads = 0;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.origin === FAKE_STORAGE && url.pathname.startsWith('/artifacts/')) {
            downloads++;
            // Slow enough for a second sync to reach its own download if nothing held it back.
            await wait(100);
          }
          return fake.fetch(input, init);
        }
      })
    };
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', '# Report')] };
    const started = await createDelegation(ctx, { prompt: 'Make a report', target: 'sandbox' }, { waitSeconds: 0 });

    const synced = await Promise.all([getTask(ctx, started.task_id, 'summary'), getTask(ctx, started.task_id, 'summary')]);
    expect(synced.map((result) => result.status)).toEqual(['completed', 'completed']);
    expect(downloads).toEqual(1);
    const record = await readTaskRecord(started.task_dir);
    expect(record.outputs?.files.map((file) => file.local_path)).toEqual([path.join('outputs', 'report.md')]);
    expect(record.outputs?.skipped).toEqual([]);
  });

  it('lists the files of a pass that a reply cut short, so the next pass does not fetch them again', async () => {
    const fake = new FakeManus();
    let downloads = 0;
    let onDownload: (() => Promise<void>) | undefined;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.origin === FAKE_STORAGE && url.pathname.startsWith('/artifacts/')) {
            downloads++;
            if (onDownload) {
              const run = onDownload;
              onDownload = undefined;
              await run();
            }
          }
          return fake.fetch(input, init);
        }
      })
    };
    fake.nextFinish = { envelope: DEFAULT_ENVELOPE, text: 'Done.', attachments: [fake.artifact('report.md', '# Report')] };
    const started = await createDelegation(ctx, { prompt: 'Make a report', target: 'sandbox' }, { waitSeconds: 0 });
    // A reply opens turn 2 while the sync downloads turn 1's artifact.
    onDownload = async () => {
      await startReply(ctx, { task_id: started.task_id, message: 'Second turn' });
    };

    expect((await getTask(ctx, started.task_id, 'summary')).status).toEqual('running');
    expect(downloads).toEqual(1);
    const record = await readTaskRecord(started.task_dir);
    expect(record.outputs?.files.map((file) => file.local_path)).toEqual([path.join('outputs', 'report.md')]);
  });

  it('reads the task again when another sync wrote since the caller read it', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'stopped', 'running'];
    let onDetail: (() => Promise<void>) | undefined;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          const isDetail = new URL(input instanceof Request ? input.url : String(input)).pathname === '/v2/task.detail';
          const response = await fake.fetch(input, init);
          if (isDetail && onDetail) {
            const run = onDetail;
            onDetail = undefined;
            await run();
          }
          return response;
        }
      })
    };
    const started = await createDelegation(ctx, { prompt: 'Waits for input', target: 'sandbox' }, { waitSeconds: 0 });
    // The wait reads `stopped`; before it syncs, another sync reads the task running again and writes that.
    onDetail = async () => {
      await getTask(ctx, started.task_id, 'summary');
    };

    const [result] = await waitForTasks(ctx, [started.task_id], 'any', { waitSeconds: 600 });
    expect(result.status).toEqual('running');
  });

  it('writes concurrent syncs in the order they read the task', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running', 'stopped'];
    let slowMessages = true;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          if (slowMessages && new URL(input instanceof Request ? input.url : String(input)).pathname === '/v2/task.listMessages') {
            slowMessages = false;
            await wait(100);
          }
          return fake.fetch(input, init);
        }
      })
    };
    const started = await createDelegation(ctx, { prompt: 'Long job', target: 'sandbox' }, { waitSeconds: 0 });

    // The first sync reads `running` and is slow to fetch the events; the second reads `stopped`.
    await Promise.all([getTask(ctx, started.task_id, 'summary'), getTask(ctx, started.task_id, 'summary')]);
    expect((await readTaskRecord(started.task_dir)).status).toEqual('completed');
  });

  it('syncs again for a turn a reply opened while the sync read the API', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'running'];
    let onMessages: (() => Promise<void>) | undefined;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          if (onMessages && new URL(input instanceof Request ? input.url : String(input)).pathname === '/v2/task.listMessages') {
            const run = onMessages;
            onMessages = undefined;
            await run();
          }
          return fake.fetch(input, init);
        }
      })
    };
    const started = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 0 });
    // The sync reads turn 1 running; a reply opens turn 2 before the sync writes. The reply's own sync would wait for this one.
    onMessages = async () => {
      await startReply(ctx, { task_id: started.task_id, message: 'Second turn' });
      fake.script(started.task_id, ['stopped']);
    };

    expect((await getTask(ctx, started.task_id, 'summary')).status).toEqual('running');
    const turn = currentTurn(await readTaskRecord(started.task_dir));
    expect(turn.n).toEqual(2);
    expect(turn.seen_running).toEqual(false);
  });

  it('keeps a turn a reply opened while task.delete ran', async () => {
    const fake = new FakeManus();
    let onDelete: (() => Promise<void>) | undefined;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          if (onDelete && new URL(input instanceof Request ? input.url : String(input)).pathname === '/v2/task.delete') {
            const run = onDelete;
            onDelete = undefined;
            await run();
          }
          return fake.fetch(input, init);
        }
      })
    };
    const first = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 600 });
    onDelete = async () => {
      await replyToTask(ctx, { task_id: first.task_id, message: 'Second turn' }, { waitSeconds: 0 });
    };

    await deleteTask(ctx, first.task_id);
    const record = await readTaskRecord(first.task_dir);
    expect(currentTurn(record).n).toEqual(2);
    expect(record.deleted_at).not.toEqual(null);
  });

  it('does not settle a turn opened during the wait with the outcome of the turn it watched', async () => {
    const fake = new FakeManus();
    let onDetail: (() => Promise<void>) | undefined;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      client: new ManusClient({
        getApiKey: () => 'test-key',
        async fetch(input, init) {
          if (onDetail && new URL(new Request(input, init).url).pathname === '/v2/task.detail') {
            const run = onDetail;
            onDetail = undefined;
            await run();
          }
          return fake.fetch(input, init);
        }
      })
    };
    const started = await createDelegation(ctx, { prompt: 'First turn', target: 'sandbox' }, { waitSeconds: 0 });
    // A reply lands while waitForTasks makes its first poll of turn 1, which then reads turn 1's stop.
    onDetail = async () => {
      await replyToTask(ctx, { task_id: started.task_id, message: 'Second turn' }, { waitSeconds: 0 });
      fake.script(started.task_id, ['stopped']);
    };

    const [result] = await waitForTasks(ctx, [started.task_id], 'any', { waitSeconds: 600 });
    expect(result.status).toEqual('running');
    const record = JSON.parse(await readFile(path.join(started.task_dir, TASK_FILES.record), 'utf8')) as { turn: { n: number, seen_running: boolean } };
    expect(record.turn.n).toEqual(2);
    expect(record.turn.seen_running).toEqual(false);
    // The watched turn's read, then a fresh read for turn 2.
    expect(fake.state(started.task_id).detailCalls).toEqual(2);
  });

  it('reports a zero-wait confirm as running and follows it while task.detail still shows the previous waiting', async () => {
    const fake = new FakeManus();
    fake.nextScript = ['running', 'waiting'];
    let follows = 0;
    const ctx: BridgeContext = {
      ...createContext(root, fake),
      follow() {
        follows++;
      }
    };
    const started = await createDelegation(ctx, { prompt: 'Email it', target: 'sandbox' }, { waitSeconds: 0 });
    fake.pushEvents(started.task_id, fake.event('status_update', { status_update: { agent_status: 'waiting', status_detail: { waiting_for_event_type: 'gmailSendAction', waiting_for_event_id: 'evt-confirm' } } }));
    expect((await getTask(ctx, started.task_id, 'summary')).status).toEqual('needs_confirmation');
    follows = 0;

    const confirmed = await confirmTask(ctx, { task_id: started.task_id, event_id: 'evt-confirm', decision: 'approve', input: { accept: true } }, { waitSeconds: 0 });
    expect(confirmed.status).toEqual('running');
    expect(follows).toEqual(1);
  });
});
