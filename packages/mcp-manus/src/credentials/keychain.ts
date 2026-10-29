import { defaultExecFile } from './exec';
import type { ExecFile, ExecFileError } from './exec';

export interface KeychainLocation {
  service: string,
  account: string
}

/** `errSecItemNotFound`: nothing matched the service and account. */
const NOT_FOUND_EXIT_CODE = 44;
const TRAILING_NEWLINE = /\r?\n$/;

export function keychainReadArgs({ service, account }: KeychainLocation): string[] {
  return ['find-generic-password', '-s', service, '-a', account, '-w'];
}

/** Reads a generic password with the macOS `security` CLI; `undefined` when the item does not exist. */
export async function readKeychainPassword(location: KeychainLocation, exec: ExecFile = defaultExecFile): Promise<string | undefined> {
  try {
    const { stdout } = await exec('security', keychainReadArgs(location), { timeout: 30000 });
    return stdout.replace(TRAILING_NEWLINE, '');
  } catch (error) {
    const e = error as ExecFileError;
    if (e.code === NOT_FOUND_EXIT_CODE) return undefined;
    throw new Error(`security find-generic-password failed: ${e.stderr?.trim() || e.message}`, { cause: error });
  }
}
