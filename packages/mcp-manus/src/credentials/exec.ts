import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Child processes are spawned directly, never through a shell, so secret references and paths need no quoting. */
export type ExecFile = (file: string, args: readonly string[], options: { timeout?: number }) => Promise<{ stdout: string, stderr: string }>;

export const defaultExecFile: ExecFile = promisify(execFile);

/** Error thrown by the promisified `execFile`: `code` is the exit code (or a system error code). */
export interface ExecFileError extends Error {
  code?: number | string,
  stdout?: string,
  stderr?: string,
  killed?: boolean,
  signal?: string
}
