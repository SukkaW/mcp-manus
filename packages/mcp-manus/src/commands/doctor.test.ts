import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { defaultConfig, LAYOUT_VERSION } from '../config/config';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import type { ExecFile } from '../credentials/exec';
import { appendIndex, newTaskRecord, writeTaskRecord } from '../records/task-record';
import type { ListedTask } from '../records/task-record';
import { checkDefaultAttachments, checkIndex, checkLayout, checkManusIgnore, checkSize, checkWorktrees } from './doctor';

const prunable: ExecFile = () => Promise.resolve({ stdout: 'worktree /repo\nHEAD abc\n\nworktree /gone\nHEAD abc\nprunable gitdir file points to non-existent location\n\n', stderr: '' });
const clean: ExecFile = () => Promise.resolve({ stdout: 'worktree /repo\nHEAD abc\n\n', stderr: '' });

describe('commands/doctor checks', () => {
  let root: string;
  let paths: BridgePaths;
  let tasks: ListedTask[];

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-doctor-'));
    paths = resolvePaths({ MANUS_MCP_ROOT: root });
    await mkdir(paths.bridgeDir, { recursive: true });
    const repo = path.join(root, 'repo');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const dir = path.join(paths.tasksDir, '2026-10', 'task-a');
    await mkdir(dir, { recursive: true });
    const record = newTaskRecord({
      short_id: 'aaaaaa', title: 'A', client: { name: 'claude', version: null }, created_at: '2026-10-30T01:00:00+08:00',
      target: 'local', working_directory: repo, isolation: 'shared', agent_profile: { requested: 'standard', actual: null }, effort: { requested: null, actual: null }, output_schema: null
    });
    record.task_id = 'TA';
    await writeTaskRecord(dir, record);
    const tree = { ...record, short_id: 'bbbbbb', task_id: 'TB', working_directory: null, isolation: 'worktree' as const, worktree: { repo, branch: 'manus/bbbbbb' } };
    const treeDir = path.join(paths.tasksDir, '2026-10', 'task-b');
    await mkdir(treeDir, { recursive: true });
    await writeTaskRecord(treeDir, tree);
    tasks = [{ dir, record }, { dir: treeDir, record: tree }];
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('compares the layout version', async () => {
    expect((await checkLayout(paths)).level).toEqual('warn');
    await writeFile(paths.layoutFile, JSON.stringify({ layout_version: LAYOUT_VERSION }));
    expect((await checkLayout(paths)).level).toEqual('ok');
    await writeFile(paths.layoutFile, JSON.stringify({ layout_version: LAYOUT_VERSION + 1 }));
    expect((await checkLayout(paths)).level).toEqual('fail');
  });

  it('reports dangling and missing index entries', async () => {
    expect((await checkIndex(paths, tasks)).detail).toInclude('0 entries point at deleted directories, 2 task directories are not indexed');
    await appendIndex(paths, { task_id: 'TA', dir: path.relative(root, tasks[0].dir), created_at: tasks[0].record.created_at });
    await appendIndex(paths, { task_id: 'TB', dir: path.relative(root, tasks[1].dir), created_at: tasks[1].record.created_at });
    expect((await checkIndex(paths, tasks)).level).toEqual('ok');
    await appendIndex(paths, { task_id: 'TX', dir: 'Tasks/2026-10/gone', created_at: '2026-10-30T01:00:00+08:00' });
    expect((await checkIndex(paths, tasks)).detail).toInclude('1 entries point at deleted directories');
  });

  it('reports stale worktrees through git and the missing .manus ignore', async () => {
    expect((await checkWorktrees(tasks, prunable)).detail).toInclude('git worktree prune');
    expect((await checkWorktrees(tasks, clean)).level).toEqual('ok');
    expect((await checkWorktrees([], clean)).detail).toEqual('none recorded');

    expect((await checkManusIgnore(tasks)).level).toEqual('warn');
    await writeFile(path.join(root, 'repo', '.gitignore'), 'node_modules/\n.manus/\n');
    expect((await checkManusIgnore(tasks)).level).toEqual('ok');
  });

  it('measures the root size', async () => {
    const check = await checkSize(paths);
    expect(check.level).toEqual('ok');
    expect(check.detail).toInclude('KB');
  });

  it('verifies that every default attachment is a file', async () => {
    const config = defaultConfig();
    expect((await checkDefaultAttachments(config)).detail).toEqual('none configured');
    const rules = path.join(root, 'rules.md');
    await writeFile(rules, 'x');
    config.defaults.attachments = [rules];
    expect((await checkDefaultAttachments(config)).level).toEqual('ok');
    config.defaults.attachments = [rules, path.join(root, 'nope.md'), root];
    const check = await checkDefaultAttachments(config);
    expect(check.level).toEqual('fail');
    expect(check.detail).toInclude('nope.md');
    expect(check.detail).toInclude(root);
  });
});
