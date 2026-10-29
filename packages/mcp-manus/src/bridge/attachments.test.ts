import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { asyncNoop } from 'foxts/noop';
import { ManusClient } from 'manus-api';
import { FakeManus } from '../../test/fake-manus';
import { BridgeError } from '../errors';
import { findRulesFiles, mergeAttachments, resolveAttachments, uploadAttachments, withFileParts, withLocalPaths } from './attachments';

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

describe('bridge/attachments', () => {
  let root: string;
  let file: string;
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-attachments-'));
    file = path.join(root, 'input.txt');
    await writeFile(file, 'hello');
    await mkdir(path.join(root, 'dir'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('accepts absolute files and rejects relative, missing and directory paths', async () => {
    const [resolved] = await resolveAttachments([file]);
    expect(resolved.bytes).toEqual(5);
    expect(path.isAbsolute(resolved.path)).toEqual(true);
    await rejects(resolveAttachments(['input.txt']), 'attachments[0] must be an absolute path');
    await rejects(resolveAttachments([file, path.join(root, 'nope.txt')]), 'attachments[1] does not exist');
    await rejects(resolveAttachments([path.join(root, 'dir')]), 'is not a file');
  });

  it('uploads each file, waits for the uploaded status and returns content parts', async () => {
    const fake = new FakeManus();
    const client = new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch });
    fake.pendingDetailChecks = 1;
    const sleeps: number[] = [];
    const uploaded = await uploadAttachments(client, await resolveAttachments([file]), (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    });
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0].file_id).toEqual('file-1');
    expect(uploaded[0].bytes).toEqual(5);
    expect(uploaded[0].part).toEqual({ type: 'file', file_id: 'file-1', filename: 'input.txt' });
    expect(fake.uploads.get('file-1')).toEqual({ filename: 'input.txt', bytes: 5, status: 'uploaded' });
    expect(sleeps).toEqual([1000]);
    const put = fake.requests.find((request) => request.method === 'PUT')!;
    expect(put.pathname).toEqual('/upload/file-1');
    expect(fake.requests.filter((request) => request.pathname === '/v2/file.detail')).toHaveLength(2);
    expect(withFileParts('Do it', uploaded)).toEqual([{ type: 'text', text: 'Do it' }, uploaded[0].part]);
  });

  it('gives up when the file never reaches the uploaded status', async () => {
    const fake = new FakeManus();
    const client = new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch });
    fake.pendingDetailChecks = 5;
    await rejects(uploadAttachments(client, await resolveAttachments([file]), asyncNoop), 'Upload of input.txt did not finish (status pending)');
    expect(fake.requests.filter((request) => request.pathname === '/v2/file.detail')).toHaveLength(3);
  });

  it('lists local paths in the prompt for local tasks', () => {
    expect(withLocalPaths('Do it', [{ path: '/a/b.txt', bytes: 1 }, { path: '/c d/e.pdf', bytes: 2 }]))
      .toEqual('Do it\n\nAttached files on this Mac (read them from these paths):\n- /a/b.txt\n- /c d/e.pdf');
  });

  it('finds MANUS.md and AGENTS.md where they exist, Manus first, and merges lists without repeating a path', async () => {
    await writeFile(path.join(root, 'MANUS.md'), 'rules\n');
    await writeFile(path.join(root, 'dir', 'AGENTS.md'), 'agents\n');
    await writeFile(path.join(root, 'CLAUDE.md'), 'claude\n');
    const found = await findRulesFiles([path.join(root, 'dir'), root, root]);
    expect(found.map((entry) => [path.basename(entry.path), entry.source])).toEqual([['MANUS.md', 'rules'], ['AGENTS.md', 'rules']]);
    const a = { path: '/x/a', bytes: 1 };
    expect(mergeAttachments([a], [{ path: '/x/a', bytes: 1, source: 'default' }, { path: '/x/b', bytes: 2, source: 'default' }], found))
      .toEqual([a, { path: '/x/b', bytes: 2, source: 'default' }, ...found]);
  });
});
