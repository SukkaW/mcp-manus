import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { defaultConfig } from '../config/config';
import { CredentialError, createCredentialProvider } from '.';
import type { ExecFile } from './exec';

function fakeExec(impl: (file: string, args: readonly string[]) => Promise<{ stdout: string, stderr: string }>) {
  const calls: Array<{ file: string, args: readonly string[] }> = [];
  const exec: ExecFile = (file, args) => {
    calls.push({ file, args });
    return impl(file, args);
  };
  return { exec, calls };
}

describe('createCredentialProvider', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mcp-manus-cred-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('lets MANUS_API_KEY override the configured source', async () => {
    const { exec, calls } = fakeExec(() => Promise.reject(new Error('should not be called')));
    const provider = createCredentialProvider(defaultConfig().credentials, { env: { MANUS_API_KEY: 'env-key' }, exec });
    expect(provider.source).toEqual('env');
    expect(await provider.getApiKey()).toEqual('env-key');
    expect(calls.length).toEqual(0);
  });

  it('reads the Keychain lazily, once, and again after invalidate()', async () => {
    const { exec, calls } = fakeExec(() => Promise.resolve({ stdout: 'kc-key\n', stderr: '' }));
    const provider = createCredentialProvider(defaultConfig().credentials, { env: {}, exec });
    expect(provider.source).toEqual('keychain');
    expect(calls.length).toEqual(0);

    const keys = await Promise.all([provider.getApiKey(), provider.getApiKey()]);
    expect(keys).toEqual(['kc-key', 'kc-key']);
    expect(await provider.getApiKey()).toEqual('kc-key');
    expect(calls.length).toEqual(1);

    provider.invalidate();
    expect(await provider.getApiKey()).toEqual('kc-key');
    expect(calls.length).toEqual(2);
  });

  it('explains a missing Keychain item', async () => {
    const { exec } = fakeExec(() => Promise.reject(Object.assign(new Error('Command failed'), { code: 44 })));
    const provider = createCredentialProvider(defaultConfig().credentials, { env: {}, exec });
    try {
      await provider.getApiKey();
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeA(CredentialError);
      expect((error as CredentialError).message).toInclude('No API key in the macOS Keychain');
      expect((error as CredentialError).hint ?? '').toInclude('security add-generic-password -U -s mcp-manus -a default -w');
    }
  });

  it('requires a 1Password reference', async () => {
    const credentials = defaultConfig().credentials;
    credentials.source = '1password';
    const provider = createCredentialProvider(credentials, { env: {} });
    await expect(provider.getApiKey()).toBeRejectedWith(CredentialError, 'No 1Password secret reference');
  });

  it('reads from 1Password with the configured account and reference', async () => {
    const fakeOp = path.join(dir, 'op');
    await writeFile(fakeOp, '#!/bin/sh\n');
    await chmod(fakeOp, 0o755);

    const credentials = defaultConfig().credentials;
    credentials.source = '1password';
    credentials.onepassword = { reference: 'op://vault/item/api key', account: 'USERUUID', method: 'cli', op_path: fakeOp };

    const { exec, calls } = fakeExec(() => Promise.resolve({ stdout: 'op-key', stderr: '' }));
    const provider = createCredentialProvider(credentials, { env: { PATH: '' }, exec });
    expect(await provider.getApiKey()).toEqual('op-key');
    expect(calls[0].file).toEqual(fakeOp);
    expect(calls[0].args).toEqual(['read', '--no-newline', '--account', 'USERUUID', 'op://vault/item/api key']);

    const empty = fakeExec(() => Promise.resolve({ stdout: '', stderr: '' }));
    await expect(createCredentialProvider(credentials, { env: { PATH: '' }, exec: empty.exec }).getApiKey()).toBeRejectedWith(CredentialError, 'empty value');
  });
});
