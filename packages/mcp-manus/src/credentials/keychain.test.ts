import { describe, it } from 'mocha';
import { expect } from 'earl';
import type { ExecFile } from './exec';
import { keychainReadArgs, readKeychainPassword } from './keychain';

function fakeExec(impl: (file: string, args: readonly string[]) => Promise<{ stdout: string, stderr: string }>) {
  const calls: Array<{ file: string, args: readonly string[], timeout?: number }> = [];
  const exec: ExecFile = (file, args, options) => {
    calls.push({ file, args, timeout: options.timeout });
    return impl(file, args);
  };
  return { exec, calls };
}

describe('keychain', () => {
  it('builds the security arguments', () => {
    expect(keychainReadArgs({ service: 'mcp-manus', account: 'default' })).toEqual(['find-generic-password', '-s', 'mcp-manus', '-a', 'default', '-w']);
  });

  it('returns the password without the trailing newline', async () => {
    const { exec, calls } = fakeExec(() => Promise.resolve({ stdout: 'secret-key\n', stderr: '' }));
    expect(await readKeychainPassword({ service: 's', account: 'a' }, exec)).toEqual('secret-key');
    expect(calls[0].file).toEqual('security');
  });

  it('returns undefined when the item does not exist', async () => {
    const { exec } = fakeExec(() => Promise.reject(Object.assign(new Error('Command failed'), { code: 44, stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n' })));
    expect(await readKeychainPassword({ service: 's', account: 'a' }, exec)).toEqual(undefined);
  });

  it('rethrows other failures with the stderr text', async () => {
    const { exec } = fakeExec(() => Promise.reject(Object.assign(new Error('Command failed'), { code: 1, stderr: 'keychain locked\n' })));
    await expect(readKeychainPassword({ service: 's', account: 'a' }, exec)).toBeRejectedWith('keychain locked');
  });
});
