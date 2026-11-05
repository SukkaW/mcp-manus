import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { wait } from 'foxts/wait';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import type { ExecFile } from '../credentials/exec';
import { TASK_FILES } from '../records/layout';
import { listTasks, newTaskRecord, readTaskRecord, withSyncLock, writeTaskRecord } from '../records/task-record';
import type { TaskRecord, TaskRecordStatus } from '../records/task-record';
import { cleanTasks } from './clean';
import type { CleanCandidate } from './clean';
import { filterTasks, formatTaskRows, parseDuration } from './list';

async function seed(paths: BridgePaths, name: string, status: TaskRecordStatus, syncedAt: string, extra: Partial<TaskRecord> = {}): Promise<string> {
  const dir = path.join(paths.tasksDir, '2026-10', name);
  await mkdir(dir, { recursive: true });
  const record = newTaskRecord({
    short_id: name.slice(-6), title: `Task ${name}`, client: { name: 'claude', version: null }, created_at: syncedAt,
    target: 'local', working_directory: null, isolation: 'shared', agent_profile: { requested: 'standard', actual: null }, effort: { requested: null, actual: null }, output_schema: null
  });
  Object.assign(record, { task_id: `T-${name}`, status, last_synced_at: syncedAt }, extra);
  await writeTaskRecord(dir, record);
  await writeFile(path.join(dir, 'report.md'), 'x'.repeat(2048));
  return dir;
}

describe('commands/list and clean', () => {
  let root: string;
  let paths: BridgePaths;
  const now = new Date('2026-10-30T12:00:00+08:00');

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-clean-'));
    paths = resolvePaths({ MANUS_MCP_ROOT: root });
    await seed(paths, '2026-10-01_0900_claude_old_aaaaaa', 'completed', '2026-10-01T09:30:00+08:00');
    await seed(paths, '2026-10-02_0900_claude_failed_bbbbbb', 'failed', '2026-10-02T09:30:00+08:00');
    await seed(paths, '2026-10-29_0900_claude_fresh_cccccc', 'completed', '2026-10-29T09:30:00+08:00');
    await seed(paths, '2026-10-03_0900_codex_running_dddddd', 'running', '2026-10-03T09:30:00+08:00', { client: { name: 'codex', version: null } });
    await seed(paths, '2026-10-04_0900_claude_tree_eeeeee', 'stopped', '2026-10-04T09:30:00+08:00', { isolation: 'worktree', worktree: { repo: '/repo', branch: 'manus/eeeeee' } });
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('parses durations and filters by status and age', async () => {
    expect(parseDuration('7d')).toEqual(7 * 86_400_000);
    expect(parseDuration('12h')).toEqual(12 * 3_600_000);
    expect(parseDuration('soon')).toEqual(undefined);
    const tasks = await listTasks(paths);
    expect(tasks.map((task) => task.record.short_id)).toEqual(['cccccc', 'eeeeee', 'dddddd', 'bbbbbb', 'aaaaaa']);
    expect(filterTasks(tasks, { status: 'completed' }).map((task) => task.record.short_id)).toEqual(['cccccc', 'aaaaaa']);
    expect(filterTasks(tasks, { sinceMs: 7 * 86_400_000, now }).map((task) => task.record.short_id)).toEqual(['cccccc']);
    const [header, row] = formatTaskRows(root, tasks.slice(0, 1)).split('\n', 2);
    expect(header).toInclude('created');
    expect(row).toInclude('2026-10-29T09:30  claude  completed  standard  -        Task 2026-10-29_0900_claude_fresh_cccccc  T-2026-10-29_0900_claude_fresh_cccccc  Tasks/2026-10/2026-10-29_0900_claude_fresh_cccccc');
  });

  it('lists finished tasks older than the cutoff, then trashes them, removing clean worktrees and skipping dirty ones', async () => {
    const trashDir = path.join(root, 'trash');
    const listed = await cleanTasks(paths, { olderThanMs: 7 * 86_400_000, yes: false, trashDir, now });
    expect(listed.map((candidate) => [candidate.task.record.short_id, candidate.outcome])).toEqual([['eeeeee', 'listed'], ['bbbbbb', 'listed'], ['aaaaaa', 'listed']]);
    expect(listed[0].bytes).toBeGreaterThan(2048);
    expect(await readdir(trashDir).catch(() => [])).toEqual([]);

    const gitCalls: string[][] = [];
    let dirty = true;
    const execFile: ExecFile = (_file, args) => {
      gitCalls.push([...args]);
      if (args[2] === 'worktree' && args[3] === 'list') return Promise.resolve({ stdout: `worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree ${path.join(paths.tasksDir, '2026-10', '2026-10-04_0900_claude_tree_eeeeee', TASK_FILES.worktree)}\nHEAD abc\nbranch refs/heads/manus/eeeeee\n\n`, stderr: '' });
      if (args[2] === 'status') return Promise.resolve({ stdout: dirty ? ' M src/a.txt\n' : '', stderr: '' });
      return Promise.resolve({ stdout: '', stderr: '' });
    };

    const first = await cleanTasks(paths, { olderThanMs: 7 * 86_400_000, yes: true, trashDir, now, execFile });
    expect(first.map((candidate) => [candidate.task.record.short_id, candidate.outcome])).toEqual([['eeeeee', 'skipped'], ['bbbbbb', 'trashed'], ['aaaaaa', 'trashed']]);
    expect(first[0].detail).toInclude('uncommitted changes');
    expect((await readdir(trashDir)).sort()).toEqual(['2026-10-01_0900_claude_old_aaaaaa', '2026-10-02_0900_claude_failed_bbbbbb']);

    dirty = false;
    const second = await cleanTasks(paths, { olderThanMs: 7 * 86_400_000, yes: true, trashDir, now, execFile });
    expect(second.map((candidate) => [candidate.task.record.short_id, candidate.outcome])).toEqual([['eeeeee', 'trashed']]);
    expect(gitCalls.some((args) => args[2] === 'worktree' && args[3] === 'remove')).toEqual(true);
    expect((await listTasks(paths)).map((task) => task.record.short_id)).toEqual(['cccccc', 'dddddd']);
  });

  it('waits for a sync holding the task and keeps a task it updated', async () => {
    const own = resolvePaths({ MANUS_MCP_ROOT: path.join(root, 'locked') });
    const dir = await seed(own, '2026-10-05_0900_claude_busy_ffffff', 'completed', '2026-10-05T09:30:00+08:00');
    let cleaning: Promise<CleanCandidate[]> | undefined;
    await withSyncLock(own, 'ffffff', async () => {
      cleaning = cleanTasks(own, { olderThanMs: 7 * 86_400_000, yes: true, trashDir: path.join(root, 'trash-locked'), now });
      await wait(100);
      const record = await readTaskRecord(dir);
      record.last_synced_at = '2026-10-30T11:59:00+08:00';
      await writeTaskRecord(dir, record);
    });
    expect((await cleaning!).map((candidate) => [candidate.outcome, candidate.detail])).toEqual([['skipped', 'updated since it was listed (now completed)']]);
    expect((await listTasks(own)).map((task) => task.record.short_id)).toEqual(['ffffff']);
  });
});
