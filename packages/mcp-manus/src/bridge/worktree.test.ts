import { execFile as execFileCb } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { BridgeError } from '../errors';
import { addWorktree, listWorktrees, removeWorktree, repoRoot } from './worktree';

const execFile = promisify(execFileCb);
const git = (cwd: string, ...args: string[]) => execFile('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });

describe('bridge/worktree', () => {
  let root: string;
  let repo: string;

  before(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'mcp-manus-worktree-')));
    repo = path.join(root, 'repo');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await writeFile(path.join(repo, 'src', 'a.txt'), 'a\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'init');
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('finds the repository root from a subdirectory and rejects directories outside a repository', async () => {
    expect(await repoRoot(path.join(repo, 'src'))).toEqual(repo);
    const outside = path.join(root, 'plain');
    await mkdir(outside);
    try {
      await repoRoot(outside);
      throw new Error('expected a rejection');
    } catch (error) {
      expect(error).toBeA(BridgeError);
      expect((error as BridgeError).message).toInclude('is not');
    }
  });

  it('adds a worktree on a new branch, refuses to remove it while dirty, and removes it once clean', async () => {
    const dest = path.join(root, 'task-1', 'worktree');
    await mkdir(path.dirname(dest), { recursive: true });
    const worktree = await addWorktree(repo, 'manus/abc123', dest);
    expect(worktree).toEqual(dest);
    expect(await readFile(path.join(worktree, 'src', 'a.txt'), 'utf8')).toEqual('a\n');
    expect((await git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim()).toEqual('manus/abc123');
    expect((await listWorktrees(repo)).map((entry) => entry.path)).toEqual([repo, worktree]);

    await writeFile(path.join(worktree, 'src', 'b.txt'), 'b\n');
    expect(await removeWorktree(repo, worktree)).toEqual('dirty');
    await rm(path.join(worktree, 'src', 'b.txt'));
    expect(await removeWorktree(repo, worktree)).toEqual('removed');
    expect((await listWorktrees(repo)).map((entry) => entry.path)).toEqual([repo]);
    expect(await removeWorktree(repo, worktree)).toEqual('missing');
    // The branch stays for the user to inspect or delete.
    expect((await git(repo, 'branch', '--list', 'manus/abc123')).stdout).toInclude('manus/abc123');
  });

  it('finds a worktree reached through a symlinked parent, so a dirty one is not taken for missing', async () => {
    const dest = path.join(root, 'task-3', 'worktree');
    await mkdir(path.dirname(dest), { recursive: true });
    await addWorktree(repo, 'manus/link00', dest);
    await writeFile(path.join(dest, 'src', 'b.txt'), 'b\n');
    await symlink(root, path.join(root, 'link'));
    expect(await removeWorktree(repo, path.join(root, 'link', 'task-3', 'worktree'))).toEqual('dirty');
  });

  it('finds a worktree added under a path whose letter case differs from the disk', async () => {
    await mkdir(path.join(root, 'task-4'));
    const dest = path.join(root, 'TASK-4', 'worktree');
    await addWorktree(repo, 'manus/case00', dest);
    await writeFile(path.join(dest, 'src', 'b.txt'), 'b\n');
    expect(await removeWorktree(repo, dest)).toEqual('dirty');
  });

  it('reports a worktree whose directory was deleted as prunable', async () => {
    const dest = path.join(root, 'task-2', 'worktree');
    await mkdir(path.dirname(dest), { recursive: true });
    await addWorktree(repo, 'manus/gone00', dest);
    await rm(dest, { recursive: true, force: true });
    const entries = await listWorktrees(repo);
    expect(entries.find((entry) => entry.path === dest)?.prunable).toEqual(true);
    expect(await removeWorktree(repo, dest)).toEqual('removed');
  });
});
