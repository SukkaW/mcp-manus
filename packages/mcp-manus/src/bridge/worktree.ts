import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { defaultExecFile } from '../credentials/exec';
import type { ExecFile, ExecFileError } from '../credentials/exec';
import { BridgeError } from '../errors';

const GIT_TIMEOUT_MS = 60000;

async function git(execFile: ExecFile, cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFile('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS });
    return stdout;
  } catch (error) {
    const failure = error as ExecFileError;
    if (failure.code === 'ENOENT') throw new BridgeError('git is not installed or not on PATH; isolation=worktree needs it.', { cause: error });
    throw new BridgeError(`git ${args[0]} failed: ${(failure.stderr ?? failure.message).trim()}`, { cause: error });
  }
}

/** The top-level directory of the repository containing `dir`; a BridgeError when it is not inside one. */
export async function repoRoot(dir: string, execFile: ExecFile = defaultExecFile): Promise<string> {
  try {
    return (await git(execFile, dir, ['rev-parse', '--show-toplevel'])).trim();
  } catch (error) {
    throw new BridgeError(`isolation=worktree needs working_directory inside a git repository; ${dir} is not (${(error as Error).message}).`, { cause: error });
  }
}

/** `git worktree add -b <branch> <dest>` from the repository's current HEAD (design D6, D14.5). Returns the real path. */
export async function addWorktree(repo: string, branch: string, dest: string, execFile: ExecFile = defaultExecFile): Promise<string> {
  await git(execFile, repo, ['worktree', 'add', '-b', branch, dest]);
  return realpath(dest);
}

export type WorktreeRemoval = 'removed' | 'dirty' | 'missing';

/** `file` through the real path of its deepest existing ancestor, so a path whose directories are gone still resolves symlinks above them. */
async function resolveExisting(file: string): Promise<string> {
  const rest: string[] = [];
  for (let current = file; ; current = path.dirname(current)) {
    try {
      // eslint-disable-next-line no-await-in-loop -- walks up until a directory exists
      return path.join(await realpath(current), ...rest.toReversed());
    } catch {
      if (path.dirname(current) === current) return file;
      rest.push(path.basename(current));
    }
  }
}

/**
 * git's entry for `dest`. git resolves symlinks (`/tmp`, a moved `MANUS_MCP_ROOT`) but keeps the letter case it was given,
 * while realpath also fixes the case, so the given path, the resolved one and the same directory on disk all count;
 * matching none reads as missing, and `clean` would trash uncommitted work.
 */
async function findWorktree(listed: readonly WorktreeEntry[], dest: string): Promise<WorktreeEntry | undefined> {
  // A symlink in place of the worktree points somewhere this task never created; following it could remove another worktree.
  if ((await lstat(dest).catch(() => null))?.isSymbolicLink()) return undefined;
  const real = await resolveExisting(dest);
  const byPath = listed.find((worktree) => worktree.path === dest || worktree.path === real);
  if (byPath) return byPath;
  const target = await stat(dest).catch(() => null);
  if (!target) return undefined;
  for (let i = 0, len = listed.length; i < len; i++) {
    // eslint-disable-next-line no-await-in-loop -- a handful of worktrees
    const info = await stat(listed[i].path).catch(() => null);
    if (info?.ino === target.ino && info.dev === target.dev) return listed[i];
  }
  return undefined;
}

/**
 * A worktree with uncommitted changes is left alone; the branch stays in the repository either way (design D14.9).
 * `moveAway` takes the directory out of place first (`clean` moves it to the Trash), and only git's entry is dropped
 * afterwards: `git worktree remove --force` would delete ignored files (`.env`, `.manus/`, build output) for good.
 */
export async function removeWorktree(repo: string, dest: string, moveAway: () => Promise<void>, execFile: ExecFile = defaultExecFile): Promise<WorktreeRemoval> {
  const entry = await findWorktree(await listWorktrees(repo, execFile), dest);
  if (!entry) return 'missing';
  if (!entry.prunable && (await git(execFile, dest, ['status', '--porcelain'])).trim() !== '') return 'dirty';
  await moveAway();
  await git(execFile, repo, ['worktree', 'remove', '--force', entry.path]);
  return 'removed';
}

export interface WorktreeEntry {
  path: string,
  /** Set when git reports the directory as gone (`git worktree prune` would drop it). */
  prunable: boolean
}

/** Parses `git worktree list --porcelain`: blocks separated by blank lines, each starting with `worktree <path>`. */
export async function listWorktrees(repo: string, execFile: ExecFile = defaultExecFile): Promise<WorktreeEntry[]> {
  const blocks = (await git(execFile, repo, ['worktree', 'list', '--porcelain'])).split('\n\n');
  const entries: WorktreeEntry[] = [];
  for (let i = 0, len = blocks.length; i < len; i++) {
    const lines = blocks[i].split('\n');
    if (!lines[0].startsWith('worktree ')) continue;
    entries.push({ path: lines[0].slice('worktree '.length), prunable: lines.some((line) => line.startsWith('prunable')) });
  }
  return entries;
}
