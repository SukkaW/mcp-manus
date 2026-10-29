import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { defaultExecFile } from './exec';
import type { ExecFile, ExecFileError } from './exec';

/** Processes started by GUI apps often lack the Homebrew directory in `PATH` (design D15.2). */
export const OP_CANDIDATE_PATHS = ['/opt/homebrew/bin/op', '/usr/local/bin/op'];

/** Time allowed for the 1Password authorization prompt (Touch ID). */
const OP_READ_TIMEOUT_MS = 60000;
const URL_SCHEME = /^https?:\/\//;

export async function findOp(configuredPath: string | null, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const candidates = configuredPath ? [configuredPath, ...OP_CANDIDATE_PATHS] : [...OP_CANDIDATE_PATHS];
  const pathDirs = (env.PATH ?? '').split(path.delimiter);
  for (let i = 0, len = pathDirs.length; i < len; i++) {
    if (pathDirs[i]) candidates.push(path.join(pathDirs[i], 'op'));
  }
  for (let i = 0, len = candidates.length; i < len; i++) {
    try {
      // eslint-disable-next-line no-await-in-loop -- candidates are checked in priority order
      await access(candidates[i], constants.X_OK);
      return candidates[i];
    } catch {
      // try the next location
    }
  }
  return undefined;
}

export interface OpReadOptions {
  opPath: string,
  /** `op://<vault>/<item>/<field>`; may contain spaces, passed as one argument. */
  reference: string,
  /** Always passed when configured: without it `op` uses the most recently signed-in account. */
  account: string | null
}

export function opReadArgs({ reference, account }: Pick<OpReadOptions, 'reference' | 'account'>): string[] {
  return ['read', '--no-newline', ...(account ? ['--account', account] : []), reference];
}

function describeOpFailure(error: ExecFileError): string {
  if (error.killed) return 'timed out waiting for 1Password';
  const stderr = error.stderr?.trim();
  return stderr ? stderr.slice(0, 500) : error.message;
}

export async function readOnePasswordSecret(options: OpReadOptions, exec: ExecFile = defaultExecFile): Promise<string> {
  try {
    const { stdout } = await exec(options.opPath, opReadArgs(options), { timeout: OP_READ_TIMEOUT_MS });
    return stdout;
  } catch (error) {
    throw new Error(`op read failed: ${describeOpFailure(error as ExecFileError)}`, { cause: error });
  }
}

export interface OpAccount {
  url?: string,
  email?: string,
  user_uuid?: string,
  account_uuid?: string
}

export async function listOpAccounts(opPath: string, exec: ExecFile = defaultExecFile): Promise<OpAccount[]> {
  const { stdout } = await exec(opPath, ['account', 'list', '--format=json'], { timeout: 30000 });
  const parsed = JSON.parse(stdout) as unknown;
  return Array.isArray(parsed) ? parsed as OpAccount[] : [];
}

export async function opVersion(opPath: string, exec: ExecFile = defaultExecFile): Promise<string> {
  const { stdout } = await exec(opPath, ['--version'], { timeout: 30000 });
  return stdout.trim();
}

/** Whether a configured `--account` value (sign-in address, account ID or user ID) names one of the listed accounts. */
export function matchesOpAccount(account: string, candidate: OpAccount): boolean {
  const normalized = account.replace(URL_SCHEME, '').toLowerCase();
  return [candidate.url, candidate.user_uuid, candidate.account_uuid, candidate.email]
    .some((value) => value?.replace(URL_SCHEME, '').toLowerCase() === normalized);
}
