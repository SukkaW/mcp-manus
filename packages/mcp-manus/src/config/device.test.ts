import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { readDesktopDeviceId } from './device';

describe('readDesktopDeviceId', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mcp-manus-device-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads deviceId from the Desktop local storage file', async () => {
    const file = path.join(dir, 'localStorage.json');
    await writeFile(file, JSON.stringify({ deviceId: '8106ee70-0000-0000-0000-000000000000', locale: 'en' }));
    expect(await readDesktopDeviceId(file)).toEqual('8106ee70-0000-0000-0000-000000000000');
  });

  it('returns undefined when the file or the key is missing', async () => {
    expect(await readDesktopDeviceId(path.join(dir, 'missing.json'))).toEqual(undefined);
    const file = path.join(dir, 'empty.json');
    await writeFile(file, JSON.stringify({ locale: 'en', deviceId: '' }));
    expect(await readDesktopDeviceId(file)).toEqual(undefined);
  });
});
