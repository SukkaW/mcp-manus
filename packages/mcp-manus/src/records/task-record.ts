import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { writeFile } from 'atomically';
import { noop } from 'foxts/noop';
import { wait } from 'foxts/wait';
import type { AgentEffort, AgentProfile, TaskEvent } from 'manus-api';
import type { BridgeStatus } from '../bridge/result';
import { LAYOUT_VERSION } from '../config/config';
import type { BridgePaths } from '../config/paths';
import { indexFile, locksDir, monthDirName, newShortId, TASK_FILES, taskDirName } from './layout';
import type { ClientName } from './layout';

export type TaskRecordStatus = 'creating' | 'create_failed' | BridgeStatus;

/** One MCP task handle per turn (design D2): delegate, reply and confirm each start a turn. */
export interface TaskTurn {
  n: number,
  /** When the turn's API call returned; the async path's stale-status grace runs from here. */
  started_at: string,
  /** `task.detail` has reported running in this turn, so a later non-running status is final. */
  seen_running: boolean,
  cancelled_at: string | null
}

/** An input file given to the task, uploaded for every target; local tasks also see its path (design D5). */
export interface RecordedAttachment {
  path: string,
  file_id: string | null,
  bytes: number,
  /** Absent when the call supplied the file; `default` from `defaults.attachments`, `rules` for a MANUS.md or AGENTS.md found in the working directory. */
  source?: 'default' | 'rules'
}

export interface RecordedOutput {
  name: string,
  /** Relative to the task directory when inside it (`outputs/<name>`), else absolute. */
  local_path: string,
  bytes: number,
  file_uid: string | null
}

/** Artifacts fetched so far, so later syncs leave them alone (design D5). */
export interface TaskOutputsRecord {
  files: RecordedOutput[],
  skipped: Array<{ name: string, reason: string, file_uid: string | null }>
}

/** `task.json` (design D14.4). Paths inside the task directory are relative, external ones absolute. */
export interface TaskRecord {
  layout_version: number,
  short_id: string,
  task_id: string | null,
  task_url: string | null,
  title: string,
  client: { name: ClientName, version: string | null },
  created_at: string,
  target: 'local' | 'sandbox',
  /** null means the task's own `workspace/`, or `worktree/` when `worktree` is set. */
  working_directory: string | null,
  isolation: 'shared' | 'worktree',
  /** `isolation=worktree`: the source repository and the branch `manus/<short_id>` checked out in `worktree/` (design D14.5). */
  worktree: { repo: string, branch: string } | null,
  agent_profile: { requested: AgentProfile, actual: AgentProfile | null },
  effort: { requested: AgentEffort | null, actual: AgentEffort | null },
  /** Last `credit_usage` seen from Manus; null until the task consumed any. */
  credits: number | null,
  /** The caller's `output_schema`, re-sent with every follow-up turn (design D9). */
  output_schema: Record<string, unknown> | null,
  attachments: RecordedAttachment[],
  outputs: TaskOutputsRecord | null,
  turn: TaskTurn | null,
  status: TaskRecordStatus,
  last_synced_at: string | null,
  /** Set by `manus_delete`: the task is gone from Manus, the local record stays (design D8). */
  deleted_at: string | null,
  /** ID of the newest event in `.raw/messages.jsonl`. */
  event_cursor: string | null,
  /**
   * The MCP server process that keeps syncing this record while the task runs. Its follower refreshes `beat_at`
   * every minute; `mcp-manus wait` watches the file while that pid is alive and the beats keep coming. Servers that
   * do not beat write no `beat_at`.
   */
  follower: { pid: number, started_at: string, beat_at?: string } | null,
  error: string | null
}

export interface TaskDirectory {
  dir: string,
  shortId: string,
  createdAt: Date
}

const MAX_DIR_ATTEMPTS = 5;

/** Creates the task directory exclusively; a name collision gets a new short ID (design D14.3). */
export async function createTaskDirectory(paths: BridgePaths, client: ClientName, title: string, createdAt = new Date()): Promise<TaskDirectory> {
  const monthDir = path.join(paths.tasksDir, monthDirName(createdAt));
  await mkdir(monthDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < MAX_DIR_ATTEMPTS; attempt++) {
    const shortId = newShortId();
    const dir = path.join(monthDir, taskDirName(createdAt, client, title, shortId));
    try {
      // eslint-disable-next-line no-await-in-loop -- retry on name collision
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    // eslint-disable-next-line no-await-in-loop -- runs once, after the exclusive mkdir succeeded
    await mkdir(path.join(dir, TASK_FILES.rawDir), { mode: 0o700 });
    return { dir, shortId, createdAt };
  }
  throw new Error(`Could not allocate a task directory under ${monthDir}`);
}

export function newTaskRecord(init: Omit<TaskRecord, 'layout_version' | 'task_id' | 'task_url' | 'worktree' | 'credits' | 'attachments' | 'outputs' | 'turn' | 'status' | 'last_synced_at' | 'deleted_at' | 'event_cursor' | 'follower' | 'error'>): TaskRecord {
  return {
    layout_version: LAYOUT_VERSION,
    ...init,
    task_id: null,
    task_url: null,
    worktree: null,
    credits: null,
    attachments: [],
    outputs: null,
    turn: null,
    status: 'creating',
    last_synced_at: null,
    deleted_at: null,
    event_cursor: null,
    follower: null,
    error: null
  };
}

/** Records written before the async path existed count as a first turn that already ran. */
export function currentTurn(record: TaskRecord): TaskTurn {
  return record.turn ?? { n: 1, started_at: record.created_at, seen_running: true, cancelled_at: null };
}

export function writeTaskRecord(dir: string, record: TaskRecord): Promise<void> {
  return writeFile(path.join(dir, TASK_FILES.record), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

type StoredRecord = Omit<TaskRecord, 'worktree' | 'credits' | 'attachments' | 'outputs' | 'turn' | 'deleted_at' | 'follower'> & Partial<Pick<TaskRecord, 'worktree' | 'credits' | 'attachments' | 'outputs' | 'turn' | 'deleted_at' | 'follower'>>;

/** Records written before the async path, downloads, worktrees and deletion existed lack the newer fields. */
export async function readTaskRecord(dir: string): Promise<TaskRecord> {
  const stored = JSON.parse(await readFile(path.join(dir, TASK_FILES.record), 'utf8')) as StoredRecord;
  return { ...stored, worktree: stored.worktree ?? null, credits: stored.credits ?? null, attachments: stored.attachments ?? [], outputs: stored.outputs ?? null, turn: stored.turn ?? null, deleted_at: stored.deleted_at ?? null, follower: stored.follower ?? null };
}

/** Where Manus works for a local task: the caller's directory, the task's worktree, or its own workspace (design D14.5). */
export function localWorkingDirectory(dir: string, record: TaskRecord): string {
  if (record.worktree) return path.join(dir, TASK_FILES.worktree);
  return record.working_directory ?? path.join(dir, TASK_FILES.workspace);
}

export interface ListedTask {
  dir: string,
  record: TaskRecord
}

/** Every task directory under `Tasks/`, newest first by `created_at`. Directories without a readable `task.json` are skipped. */
export async function listTasks(paths: BridgePaths): Promise<ListedTask[]> {
  let months: string[];
  try {
    months = await readdir(paths.tasksDir);
  } catch {
    return [];
  }
  const tasks: ListedTask[] = [];
  for (let m = 0, mlen = months.length; m < mlen; m++) {
    const monthDir = path.join(paths.tasksDir, months[m]);
    let names: string[];
    try {
      // eslint-disable-next-line no-await-in-loop -- sequential scan
      names = await readdir(monthDir);
    } catch {
      continue;
    }
    for (let n = 0, nlen = names.length; n < nlen; n++) {
      const dir = path.join(monthDir, names[n]);
      try {
        // eslint-disable-next-line no-await-in-loop -- sequential scan
        tasks.push({ dir, record: await readTaskRecord(dir) });
      } catch {
        // not a task directory
      }
    }
  }
  return tasks.sort((a, b) => (a.record.created_at < b.record.created_at ? 1 : -1));
}

async function readRawEventsText(dir: string): Promise<string> {
  try {
    return await readFile(path.join(dir, TASK_FILES.rawEvents), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export async function readRawEvents(dir: string): Promise<TaskEvent[]> {
  return parseRawEvents(await readRawEventsText(dir));
}

function parseRawEvents(text: string): TaskEvent[] {
  const lines = text.split('\n');
  const events: TaskEvent[] = [];
  for (let i = 0, len = lines.length; i < len; i++) {
    if (!lines[i]) continue;
    try {
      events.push(JSON.parse(lines[i]) as TaskEvent);
    } catch {
      // a torn line from an interrupted write; the next sync appends the event again
    }
  }
  return events;
}

/** Appends the events not yet on disk and returns the full ascending list (design D14.4, append-only). */
export async function mergeNewEvents(dir: string, fetched: readonly TaskEvent[]): Promise<TaskEvent[]> {
  const text = await readRawEventsText(dir);
  const stored = parseRawEvents(text);
  const known = new Set<string>();
  for (let i = 0, len = stored.length; i < len; i++) known.add(stored[i].id);
  let lines = '';
  for (let i = 0, len = fetched.length; i < len; i++) {
    const event = fetched[i];
    if (known.has(event.id)) continue;
    known.add(event.id);
    stored.push(event);
    lines += `${JSON.stringify(event)}\n`;
  }
  // After a torn write the file ends mid-line; the next event starts its own line, or both would be lost to a sync that reads on from the newest stored one.
  if (lines) await appendFile(path.join(dir, TASK_FILES.rawEvents), text && !text.endsWith('\n') ? `\n${lines}` : lines, { mode: 0o600 });
  return stored;
}

export interface TaskOutputs {
  report: string,
  result: string,
  transcript: string
}

export async function writeTaskOutputs(dir: string, outputs: TaskOutputs): Promise<void> {
  await writeFile(path.join(dir, TASK_FILES.report), outputs.report, { mode: 0o600 });
  await writeFile(path.join(dir, TASK_FILES.result), outputs.result, { mode: 0o600 });
  await writeFile(path.join(dir, TASK_FILES.transcript), outputs.transcript, { mode: 0o600 });
}

export interface IndexEntry {
  task_id: string,
  /** Relative to the root directory, so the root can move (design D14.4). */
  dir: string,
  created_at: string
}

export async function appendIndex(paths: BridgePaths, entry: IndexEntry): Promise<void> {
  await mkdir(paths.bridgeDir, { recursive: true, mode: 0o700 });
  await appendFile(indexFile(paths), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export async function readIndex(paths: BridgePaths): Promise<IndexEntry[]> {
  let text: string;
  try {
    text = await readFile(indexFile(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const lines = text.split('\n');
  const entries: IndexEntry[] = [];
  for (let i = 0, len = lines.length; i < len; i++) {
    if (!lines[i]) continue;
    try {
      entries.push(JSON.parse(lines[i]) as IndexEntry);
    } catch {
      // torn line
    }
  }
  return entries;
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** Index first; falls back to scanning every `task.json` when the index is missing or stale (design D2). */
export async function findTaskDir(paths: BridgePaths, taskId: string): Promise<string | undefined> {
  const entries = await readIndex(paths);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].task_id !== taskId) continue;
    const dir = path.join(paths.root, entries[i].dir);
    // eslint-disable-next-line no-await-in-loop -- newest matching entry first
    if (await isDirectory(dir)) return dir;
  }

  let months: string[];
  try {
    months = await readdir(paths.tasksDir);
  } catch {
    return undefined;
  }
  for (let m = 0, mlen = months.length; m < mlen; m++) {
    const monthDir = path.join(paths.tasksDir, months[m]);
    let names: string[];
    try {
      // eslint-disable-next-line no-await-in-loop -- sequential scan
      names = await readdir(monthDir);
    } catch {
      continue;
    }
    for (let n = 0, nlen = names.length; n < nlen; n++) {
      const dir = path.join(monthDir, names[n]);
      try {
        // eslint-disable-next-line no-await-in-loop -- sequential scan
        const record = await readTaskRecord(dir);
        if (record.task_id === taskId) return dir;
      } catch {
        // not a task directory
      }
    }
  }
  return undefined;
}

/** A lock not touched for this long, or whose owner pid has exited, is treated as left behind by a dead process (design D14.7). */
const LOCK_STALE_MS = 60000;
/** The holder touches the lock this often, so a long hold (a reply's send to Manus) is not taken for a dead one. */
const LOCK_REFRESH_MS = 15000;
const LOCK_WAIT_MS = 15000;
const LOCK_POLL_MS = 250;
/** As long as a lock's own staleness: a guard holder stalled for less (a slow disk, a paused process) still owns the takeover. */
const TAKEOVER_STALE_MS = LOCK_STALE_MS;

/** `kill -0` only probes; false once the pid has exited. EPERM means the process exists but may not be signalled (another user, or a sandbox). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === 'object'
      && error != null
      && 'code' in error
      && typeof error.code === 'string'
    ) {
      return error.code === 'EPERM';
    }
    return false;
  }
}

/** Another holder kept the lock for longer than the caller would wait. */
export class LockTimeoutError extends Error {
  override readonly name = 'LockTimeoutError';
}

/** One writer per task directory, across mcp-manus processes (design D14.7). `waitMs` bounds the wait for another holder. */
export function withTaskLock<T>(paths: BridgePaths, shortId: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS, signal?: AbortSignal): Promise<T> {
  return withLock(paths, shortId, `${shortId}.lock`, fn, waitMs, signal);
}

/**
 * One sync per task at a time, across mcp-manus processes: its API reads, downloads and record write
 * stay in order, and two syncs never download the same file. Writers that only touch the record take
 * the task lock alone, so they are not held up by downloads.
 */
export function withSyncLock<T>(paths: BridgePaths, shortId: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS, signal?: AbortSignal): Promise<T> {
  return withLock(paths, shortId, `${shortId}.sync.lock`, fn, waitMs, signal);
}

/** Whether the lock was left behind by a dead process; undefined once it is gone. */
async function lockStale(lock: string, ownerFile: string): Promise<boolean | undefined> {
  let age: number;
  try {
    age = Date.now() - (await stat(lock)).mtimeMs;
  } catch {
    return undefined;
  }
  // The pid file lands right after mkdir; a lock seen without one is judged by age alone.
  const owner = Number(await readFile(ownerFile, 'utf8').catch(() => '0'));
  return age > LOCK_STALE_MS || (owner > 0 && !processAlive(owner));
}

/**
 * Removes a stale lock one contender at a time, judging it again under the guard: otherwise a contender that
 * judged the old lock stale could remove the lock another contender has just taken, and both would hold it.
 * False while another contender's takeover is under way.
 */
async function removeStaleLock(lock: string, ownerFile: string): Promise<boolean> {
  const guard = `${lock}.takeover`;
  try {
    await mkdir(guard);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // A takeover takes milliseconds; an older guard was left by a process that died during one.
    const guardTime = (await stat(guard).catch(() => null))?.mtimeMs;
    if (guardTime !== undefined && Date.now() - guardTime > TAKEOVER_STALE_MS) await rm(guard, { recursive: true, force: true });
    return false;
  }
  try {
    if (await lockStale(lock, ownerFile)) await rm(lock, { recursive: true, force: true });
    return true;
  } finally {
    await rm(guard, { recursive: true, force: true });
  }
}

/** `signal` ends the wait early, as a LockTimeoutError. */
async function withLock<T>(paths: BridgePaths, shortId: string, name: string, fn: () => Promise<T>, waitMs: number, signal?: AbortSignal): Promise<T> {
  const dir = locksDir(paths);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, name);
  const ownerFile = path.join(lock, 'pid');
  // In a file of its own, so mcp-manus versions that read `pid` as a bare number still can.
  const tokenFile = path.join(lock, 'token');
  const token = randomUUID();
  const started = Date.now();
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- lock acquisition loop
      await mkdir(lock);
      // eslint-disable-next-line no-await-in-loop -- runs once, after the exclusive mkdir succeeded
      await writeFile(ownerFile, String(process.pid), { mode: 0o600 });
      // eslint-disable-next-line no-await-in-loop -- see above
      await writeFile(tokenFile, token, { mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // eslint-disable-next-line no-await-in-loop -- lock acquisition loop
    const stale = await lockStale(lock, ownerFile);
    if (stale === undefined) continue;
    // eslint-disable-next-line no-await-in-loop -- lock acquisition loop
    if (stale && await removeStaleLock(lock, ownerFile)) continue;
    if (signal?.aborted || Date.now() - started > waitMs) {
      throw new LockTimeoutError(`Task ${shortId} is being updated by another mcp-manus process; try again in a moment.`);
    }
    // eslint-disable-next-line no-await-in-loop -- lock acquisition loop
    await wait(LOCK_POLL_MS);
  }
  const refresh = setInterval(() => {
    const now = new Date();
    utimes(lock, now, now).catch(noop);
  }, LOCK_REFRESH_MS);
  refresh.unref();
  try {
    return await fn();
  } finally {
    clearInterval(refresh);
    // A lock judged stale and taken over belongs to its new holder.
    if (await readFile(tokenFile, 'utf8').catch(() => '') === token) await rm(lock, { recursive: true, force: true });
  }
}
