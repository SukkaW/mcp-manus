import { realpath } from 'node:fs/promises';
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

/** A worktree with uncommitted changes is left alone; the branch stays in the repository either way (design D14.9). */
export async function removeWorktree(repo: string, dest: string, execFile: ExecFile = defaultExecFile): Promise<WorktreeRemoval> {
  const listed = await listWorktrees(repo, execFile);
  // git resolves symlinks (`/tmp`, a moved `MANUS_MCP_ROOT`) but keeps the letter case it was given, while realpath also
  // fixes the case; a path matching neither reads as missing, and `clean` would trash uncommitted work.
  const real = path.join(await realpath(path.dirname(dest)).catch(() => path.dirname(dest)), path.basename(dest));
  const entry = listed.find((worktree) => worktree.path === dest || worktree.path === real);
  if (!entry) return 'missing';
  if (!entry.prunable && (await git(execFile, dest, ['status', '--porcelain'])).trim() !== '') return 'dirty';
  await git(execFile, repo, ['worktree', 'remove', '--force', dest]);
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
