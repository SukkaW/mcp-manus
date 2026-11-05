import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { ManusApiError, ManusClient } from 'manus-api';
import type { TaskAttachment, TaskEvent } from 'manus-api';
import { FakeManus } from '../../test/fake-manus';
import { BridgeError } from '../errors';
import { newTaskRecord } from '../records/task-record';
import type { TaskOutputsRecord, TaskRecord } from '../records/task-record';
import { autoDownload, downloadArtifacts, downloadTo, localPathOf, removeAddedOutputs, safeFileName } from './downloads';

const MB = 1024 * 1024;

function record(): TaskRecord {
  const value = newTaskRecord({
    short_id: 'abc123',
    title: 'Test',
    client: { name: 'claude', version: null },
    created_at: '2026-10-29T16:00:00+08:00',
    target: 'sandbox',
    working_directory: null,
    isolation: 'shared',
    agent_profile: { requested: 'standard', actual: null },
    effort: { requested: null, actual: null },
    output_schema: null
  });
  value.task_id = 'T1';
  return value;
}

describe('bridge/downloads', () => {
  let root: string;
  let fake: FakeManus;
  let client: ManusClient;
  let dirs = 0;
  const taskDir = async () => {
    const dir = path.join(root, `task-${++dirs}`);
    await mkdir(dir);
    return dir;
  };
  const finalMessage = (attachments: TaskAttachment[]): TaskEvent[] => [
    fake.event('assistant_message', { assistant_message: { content: 'Done.', delivery_kind: 'result', attachments } })
  ];

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-downloads-'));
    fake = new FakeManus();
    client = new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch });
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('keeps only a safe basename', () => {
    expect(safeFileName({ filename: '../etc/passwd' }, 0)).toEqual('passwd');
    expect(safeFileName({ filename: '.hidden' }, 0)).toEqual('_hidden');
    expect(safeFileName({ filename: 'we\u{7}ird\\name.txt' }, 0)).toEqual('we_ird_name.txt');
    expect(safeFileName({ path: '/home/ubuntu/out/report.md' }, 0)).toEqual('report.md');
    expect(safeFileName({}, 2)).toEqual('attachment-3');
  });

  it('downloads the final answer into outputs/, skips what exceeds the budget, and does nothing twice', async () => {
    const dir = await taskDir();
    const small = fake.artifact('small.txt', 'hello');
    const big = fake.artifact('big.bin', new Uint8Array(2 * MB));
    const current = record();

    const first = await autoDownload(client, dir, current, finalMessage([small, big]), 1);
    expect(first.outputs.files).toEqual([{ name: 'small.txt', local_path: 'outputs/small.txt', bytes: 5, file_uid: small.file_uid! }]);
    expect(first.outputs.skipped).toEqual([{ name: 'big.bin', reason: 'over the 1 MB auto-download budget', file_uid: big.file_uid! }]);
    expect(first.notes).toEqual(['big.bin was not downloaded (over the 1 MB auto-download budget); fetch it with manus_download.']);
    expect(await readFile(path.join(dir, 'outputs', 'small.txt'), 'utf8')).toEqual('hello');
    expect(await readdir(path.join(dir, 'outputs'))).toEqual(['small.txt']);

    current.outputs = first.outputs;
    const fetches = fake.requests.filter((request) => request.pathname.startsWith('/artifacts/')).length;
    const second = await autoDownload(client, dir, current, finalMessage([small, big]), 1);
    expect(second.outputs).toEqual(first.outputs);
    expect(second.notes).toEqual([]);
    expect(fake.requests.filter((request) => request.pathname.startsWith('/artifacts/')).length).toEqual(fetches);
  });

  it('fetches a later turn\'s file with a reused name and maps each file_uid to its own copy', async () => {
    const dir = await taskDir();
    const current = record();
    const turn1 = fake.artifact('report.md', 'one');
    const turn2 = fake.artifact('report.md', 'two');
    current.outputs = (await autoDownload(client, dir, current, finalMessage([turn1]), 100)).outputs;

    const { outputs } = await autoDownload(client, dir, current, finalMessage([turn2]), 100);
    expect(outputs.files.map((file) => file.local_path)).toEqual(['outputs/report.md', 'outputs/report-2.md']);
    expect(await readFile(path.join(dir, 'outputs', 'report-2.md'), 'utf8')).toEqual('two');
    expect(localPathOf(dir, outputs, turn1, 'report.md')).toEqual(path.join(dir, 'outputs', 'report.md'));
    expect(localPathOf(dir, outputs, turn2, 'report.md')).toEqual(path.join(dir, 'outputs', 'report-2.md'));
  });

  it('retries a skipped artifact recorded without a file_uid, and leaves out what the signal cut off', async () => {
    const dir = await taskDir();
    const current = record();
    const big = fake.artifact('big.bin', 'now small');
    current.outputs = { files: [], skipped: [{ name: 'big.bin', reason: 'over the 1 MB auto-download budget' } as TaskOutputsRecord['skipped'][number]] };

    const retried = await autoDownload(client, dir, current, finalMessage([big]), 100);
    expect(retried.outputs.files).toEqual([{ name: 'big.bin', local_path: 'outputs/big.bin', bytes: 9, file_uid: big.file_uid! }]);

    const late = fake.artifact('late.txt', 'late');
    const fetches = fake.requests.filter((request) => request.pathname.startsWith('/artifacts/')).length;
    const cut = await autoDownload(client, dir, record(), finalMessage([late]), 100, AbortSignal.abort());
    expect(cut.outputs).toEqual({ files: [], skipped: [] });
    expect(cut.notes).toEqual(['late.txt was not downloaded within this call; manus_get downloads it.']);
    expect(fake.requests.filter((request) => request.pathname.startsWith('/artifacts/')).length).toEqual(fetches);
  });

  it('stops a download cut off midway, keeps no partial file and records nothing', async () => {
    const dir = await taskDir();
    const stop = new AbortController();
    let pulls = 0;
    // A body that never ends: only the signal can finish this download.
    const endless: Parameters<typeof autoDownload>[0] = {
      downloadFromUrl: () => Promise.resolve(new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024));
          if (++pulls === 3) stop.abort();
        }
      }))),
      artifactList: () => Promise.reject(new Error('a cut-off download must not look for another link'))
    };
    // A budget the body cannot reach, so the signal is what ends it.
    const { outputs, notes } = await autoDownload(endless, dir, record(), finalMessage([fake.artifact('slow.bin', '')]), 1_000_000, stop.signal);
    expect(outputs).toEqual({ files: [], skipped: [] });
    expect(notes).toEqual(['slow.bin was not downloaded within this call; manus_get downloads it.']);
    expect(await readdir(path.join(dir, 'outputs'))).toEqual([]);
  });

  it('returns new lists, so removeAddedOutputs deletes the files a pass added', async () => {
    const dir = await taskDir();
    const current = record();
    const turn1 = fake.artifact('report.md', 'one');
    current.outputs = (await autoDownload(client, dir, current, finalMessage([turn1]), 100)).outputs;

    const { outputs } = await autoDownload(client, dir, current, finalMessage([fake.artifact('report.md', 'two')]), 100);
    await removeAddedOutputs(dir, current.outputs, outputs);
    expect(await readdir(path.join(dir, 'outputs'))).toEqual(['report.md']);
  });

  it('manus_download clears only the skipped entry of the file_uid it fetched', async () => {
    const dir = await taskDir();
    const current = record();
    const report = fake.artifact('report.md', 'two');
    current.outputs = { files: [], skipped: [{ name: 'report.md', reason: 'earlier turn', file_uid: 'uid-earlier' }, { name: 'report.md', reason: 'this turn', file_uid: report.file_uid! }] };
    const { outputs } = await downloadArtifacts(client, dir, current, finalMessage([report]), { names: ['report.md'] });
    expect(outputs.skipped).toEqual([{ name: 'report.md', reason: 'earlier turn', file_uid: 'uid-earlier' }]);
  });

  it('cuts off a body of unknown length past the budget and removes the partial file', async () => {
    const dir = await taskDir();
    const stream = fake.artifact('stream.bin', new Uint8Array(3 * MB), { withLength: false });
    const { outputs } = await autoDownload(client, dir, record(), finalMessage([stream]), 2);
    expect(outputs.files).toEqual([]);
    expect(outputs.skipped[0].reason).toEqual('over the 2 MB auto-download budget');
    expect(await readdir(path.join(dir, 'outputs'))).toEqual([]);
  });

  it('never overwrites: a name clash gets a numbered file', async () => {
    const dir = await taskDir();
    await mkdir(path.join(dir, 'outputs'));
    await writeFile(path.join(dir, 'outputs', 'report.md'), 'old');
    const fresh = fake.artifact('report.md', 'new');
    const { outputs } = await autoDownload(client, dir, record(), finalMessage([fresh]), 100);
    expect(outputs.files[0].local_path).toEqual('outputs/report-2.md');
    expect(await readFile(path.join(dir, 'outputs', 'report.md'), 'utf8')).toEqual('old');
    expect(await readFile(path.join(dir, 'outputs', 'report-2.md'), 'utf8')).toEqual('new');
  });

  it('leaves a .part file it did not create alone and downloads under a free name', async () => {
    const dir = await taskDir();
    await mkdir(path.join(dir, 'outputs'));
    const foreign = path.join(dir, 'outputs', 'report.md.part');
    await writeFile(foreign, 'in progress');
    const fresh = fake.artifact('report.md', 'new');
    const { outputs } = await autoDownload(client, dir, record(), finalMessage([fresh]), 100);
    expect(outputs.files[0].local_path).toEqual('outputs/report-2.md');
    expect(await readFile(foreign, 'utf8')).toEqual('in progress');

    const saved = await downloadTo(client, fresh.url!, path.join(dir, 'outputs'), 'report.md');
    expect(saved.path).toEqual(path.join(dir, 'outputs', 'report-3.md'));
    expect(await readFile(foreign, 'utf8')).toEqual('in progress');
  });

  it('never replaces a file that appears under the chosen name while the body streams', async () => {
    const dir = await taskDir();
    const taken = path.join(dir, 'notes.md');
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await writeFile(taken, 'mine');
        controller.enqueue(new TextEncoder().encode('artifact'));
        controller.close();
      }
    }, { highWaterMark: 0 });
    const saved = await downloadTo({ downloadFromUrl: () => Promise.resolve(new Response(body)) }, 'https://storage.test/notes.md', dir, 'notes.md');
    expect(saved.path).toEqual(path.join(dir, 'notes-2.md'));
    expect(await readFile(taken, 'utf8')).toEqual('mine');
    expect(await readFile(saved.path, 'utf8')).toEqual('artifact');
    expect((await readdir(dir)).sort()).toEqual(['notes-2.md', 'notes.md']);
  });

  it('clears a .part a crashed download left in outputs/, so its name is used again', async () => {
    const dir = await taskDir();
    await mkdir(path.join(dir, 'outputs'));
    const orphan = path.join(dir, 'outputs', 'report.md.part');
    await writeFile(orphan, 'half');
    const old = new Date(Date.now() - (20 * 60 * 1000));
    await utimes(orphan, old, old);
    const { outputs } = await autoDownload(client, dir, record(), finalMessage([fake.artifact('report.md', 'new')]), 100);
    expect(outputs.files[0].local_path).toEqual('outputs/report.md');
    expect(await readdir(path.join(dir, 'outputs'))).toEqual(['report.md']);
  });

  it('manus_download leaves what its call has no time left for to a later call', async () => {
    const dir = await taskDir();
    const late = fake.artifact('late.md', 'x');
    const requests = fake.requests.length;
    const { outputs, notes } = await downloadArtifacts(client, dir, record(), finalMessage([late]), { signal: AbortSignal.abort() });
    expect(outputs.files).toEqual([]);
    expect(notes).toEqual(['late.md was not downloaded within this call; call manus_download again.']);
    expect(fake.requests.length).toEqual(requests);
  });

  it('cuts the fresh-link lookup off with the call\'s signal', async () => {
    const dir = await taskDir();
    const hanging: Parameters<typeof autoDownload>[0] = {
      downloadFromUrl: () => Promise.reject(new ManusApiError('fetch failed', { status: 0, code: 'network' })),
      artifactList: (_params, signal) => new Promise((_resolve, reject) => {
        if (signal?.aborted) reject(new Error('aborted'));
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })
    };
    const { outputs, notes } = await autoDownload(hanging, dir, record(), finalMessage([fake.artifact('slow.md', 'x')]), 100, AbortSignal.timeout(100));
    expect(outputs.files).toEqual([]);
    expect(notes).toEqual(['slow.md was not downloaded within this call; manus_get downloads it.']);
  });

  it('downloads automatically through a fresh link when the stored one has expired', async () => {
    const dir = await taskDir();
    const stored = fake.artifact('expired.md', 'old link');
    fake.refuse(stored.url!);
    const fresh = fake.artifact('expired.md', 'fresh link');
    fake.artifacts = [{ id: 'art-2', task_id: 'T1', filename: 'expired.md', url: fresh.url }];
    const { outputs, notes } = await autoDownload(client, dir, record(), finalMessage([stored]), 100);
    expect(notes).toEqual([]);
    expect(outputs.files.map((file) => file.local_path)).toEqual(['outputs/expired.md']);
    expect(await readFile(path.join(dir, 'outputs', 'expired.md'), 'utf8')).toEqual('fresh link');
  });

  it('manus_download fetches named artifacts into another directory and falls back to artifact.list for a refused link', async () => {
    const dir = await taskDir();
    const dest = path.join(root, 'dest');
    await mkdir(dest);
    const a = fake.artifact('a.txt', 'A');
    const b = fake.artifact('b.txt', 'B');
    fake.refuse(b.url!);
    const replacement = fake.artifact('b.txt', 'B-fresh');
    fake.artifacts = [{ id: 'art-1', task_id: 'T1', filename: 'b.txt', url: replacement.url }];
    const current = record();

    const { outputs, notes } = await downloadArtifacts(client, dir, current, finalMessage([a, b]), { names: ['b.txt'], destDir: dest });
    expect(notes).toEqual([]);
    expect(outputs.files).toEqual([{ name: 'b.txt', local_path: path.join(dest, 'b.txt'), bytes: 7, file_uid: b.file_uid! }]);
    expect(await readFile(path.join(dest, 'b.txt'), 'utf8')).toEqual('B-fresh');
    expect(localPathOf(dir, outputs, b, 'b.txt')).toEqual(path.join(dest, 'b.txt'));
    expect(localPathOf(dir, outputs, a, 'a.txt')).toEqual(null);

    current.outputs = outputs;
    const everything = await downloadArtifacts(client, dir, current, finalMessage([a, b]), {});
    expect(everything.outputs.files.map((file) => file.local_path)).toEqual([path.join(dest, 'b.txt'), 'outputs/a.txt', 'outputs/b.txt']);

    try {
      await downloadArtifacts(client, dir, current, finalMessage([a, b]), { names: ['zzz'] });
      throw new Error('expected a rejection');
    } catch (error) {
      expect(error).toBeA(BridgeError);
      expect((error as BridgeError).message).toEqual('No artifact named "zzz". Available: a.txt, b.txt.');
    }
  });
});
