import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import type { ExecFile } from './exec';
import { findOp, listOpAccounts, matchesOpAccount, opReadArgs, readOnePasswordSecret } from './onepassword';

function fakeExec(impl: (file: string, args: readonly string[]) => Promise<{ stdout: string, stderr: string }>) {
  const calls: Array<{ file: string, args: readonly string[], timeout?: number }> = [];
  const exec: ExecFile = (file, args, options) => {
    calls.push({ file, args, timeout: options.timeout });
    return impl(file, args);
  };
  return { exec, calls };
}

describe('onepassword', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mcp-manus-op-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('passes the reference as one argument and the account only when configured', () => {
    expect(opReadArgs({ reference: 'op://vault/item/api key', account: 'AJGV2J7Z' })).toEqual(['read', '--no-newline', '--account', 'AJGV2J7Z', 'op://vault/item/api key']);
    expect(opReadArgs({ reference: 'op://vault/item/field', account: null })).toEqual(['read', '--no-newline', 'op://vault/item/field']);
  });

  it('reads the secret with a 60 s budget for the authorization prompt', async () => {
    const { exec, calls } = fakeExec(() => Promise.resolve({ stdout: 'the-key', stderr: '' }));
    expect(await readOnePasswordSecret({ opPath: '/opt/homebrew/bin/op', reference: 'op://v/i/f', account: null }, exec)).toEqual('the-key');
    expect(calls[0].file).toEqual('/opt/homebrew/bin/op');
    expect(calls[0].timeout).toEqual(60000);
  });

  it('reports op failures without the secret', async () => {
    const { exec } = fakeExec(() => Promise.reject(Object.assign(new Error('Command failed'), { code: 1, stderr: '[ERROR] 2026/10/29 16:50:10 could not connect to the 1Password desktop app\n' })));
    await expect(readOnePasswordSecret({ opPath: 'op', reference: 'op://v/i/f', account: null }, exec)).toBeRejectedWith('could not connect to the 1Password desktop app');

    const timedOut = fakeExec(() => Promise.reject(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' })));
    await expect(readOnePasswordSecret({ opPath: 'op', reference: 'op://v/i/f', account: null }, timedOut.exec)).toBeRejectedWith('timed out');
  });

  it('lists accounts from JSON output', async () => {
    const accounts = [{ url: 'my.1password.com', email: 'a@example.com', user_uuid: 'U1', account_uuid: 'A1' }];
    const { exec, calls } = fakeExec(() => Promise.resolve({ stdout: JSON.stringify(accounts), stderr: '' }));
    expect(await listOpAccounts('op', exec)).toEqual(accounts);
    expect(calls[0].args).toEqual(['account', 'list', '--format=json']);

    const broken = fakeExec(() => Promise.resolve({ stdout: '{}', stderr: '' }));
    expect(await listOpAccounts('op', broken.exec)).toEqual([]);
  });

  it('matches a configured account by address, user ID or account ID', () => {
    const account = { url: 'my.1password.com', email: 'a@example.com', user_uuid: 'USERUUID', account_uuid: 'ACCTUUID' };
    expect(matchesOpAccount('https://my.1password.com', account)).toEqual(true);
    expect(matchesOpAccount('useruuid', account)).toEqual(true);
    expect(matchesOpAccount('ACCTUUID', account)).toEqual(true);
    expect(matchesOpAccount('other.1password.com', account)).toEqual(false);
  });

  it('prefers the configured op path when it is executable', async () => {
    const fakeOp = path.join(dir, 'op');
    await writeFile(fakeOp, '#!/bin/sh\n');
    await chmod(fakeOp, 0o755);
    expect(await findOp(fakeOp, { PATH: '' })).toEqual(fakeOp);
    expect(await findOp(path.join(dir, 'nope'), { PATH: dir })).toEqual((await findOp(null, { PATH: '' })) ?? fakeOp);
  });
});
