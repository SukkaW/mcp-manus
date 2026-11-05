import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { extractErrorMessage } from 'foxts/extract-error-message';
import { appendArrayInPlace } from 'foxts/append-array-in-place';
import { finalAssistantMessage, ManusApiError, outputAttachments, parseAgentProfile, pendingWaiting, structuredOutput } from 'manus-api';
import type { CreateTaskRequest, ListMessagesResponse, ManusClient, Message, ParsedAgentProfile, Task, TaskEvent } from 'manus-api';
import { resolveAgentProfile } from '../agent-profile';
import { MAX_WAIT_SECONDS, resolveDeviceId } from '../config/config';
import { BridgeError, describeError } from '../errors';
import type { BridgeConfig } from '../config/config';
import { PACKAGE_VERSION } from '../guidance';
import type { BridgePaths } from '../config/paths';
import { localIsoString, TASK_FILES } from '../records/layout';
import type { ClientName } from '../records/layout';
import { renderReport, renderTranscript } from '../records/render';
import {
  appendIndex, createTaskDirectory, currentTurn, findTaskDir, localWorkingDirectory, LockTimeoutError, mergeNewEvents, newTaskRecord, readRawEvents, readTaskRecord,
  withSyncLock, withTaskLock, writeTaskOutputs, writeTaskRecord
} from '../records/task-record';
import type { TaskRecord, TaskTurn } from '../records/task-record';
import { appendAudit } from '../records/audit';
import type { AuditAction } from '../records/audit';
import type { Logger } from '../records/logs';
import type { ExecFile } from '../credentials/exec';
import { findRulesFiles, mergeAttachments, resolveAttachments, uploadAttachments, withFileParts, withLocalPaths } from './attachments';
import type { ResolvedAttachment } from './attachments';
import { autoDownload, downloadArtifacts, localPathOf, removeAddedOutputs, safeFileName } from './downloads';
import type { DownloadOutcome, DownloadRequest } from './downloads';
import { buildEnvelopeSchema, MAX_RESULT_SCHEMA_DEPTH, parseEnvelope, schemaDepth } from './envelope';
import type { Envelope } from './envelope';
import type { ConfirmInput, DelegateInput, DownloadInput, ReplyInput } from './params';
import { DEADLINE_READ_MS, isActive, STALE_TERMINAL_GRACE_MS, trustsTerminal, waitForTask } from './poll';
import type { WaitForTaskOptions, WaitOutcome } from './poll';
import { capResult, digestOf, nextHint } from './result';
import type { BridgeResult, Pending, TaskDigest } from './result';
import { classifyWaiting, currentTurnEvents, deriveStatus, latestErrorText } from './status';
import { addWorktree, repoRoot } from './worktree';

export { BridgeError };

export interface BridgeContext {
  config: BridgeConfig,
  paths: BridgePaths,
  client: ManusClient,
  env: NodeJS.ProcessEnv,
  clientName: ClientName,
  clientVersion: string | null,
  /** Title prefix, e.g. `Claude` (design D12). */
  clientLabel: string,
  /** Run log under `.bridge/logs/`; absent in tests. */
  log?: Logger,
  /** Runs `git` for worktrees; injected by tests. */
  execFile?: ExecFile,
  /** Set by the MCP server: keeps syncing a task that is still running after a call returned (design D16). */
  follow?: (ctx: BridgeContext, loaded: LoadedTask) => void,
  /** Injected by tests to run the wait loop against a fake clock. */
  timers?: Pick<WaitForTaskOptions, 'now' | 'sleep'>
}

export interface WaitControls {
  waitSeconds: number,
  signal?: AbortSignal,
  onProgress?: (message: string) => void | Promise<void>
}

/** Sent in place of `task.confirmAction` for `decision: reject` (design D10): any ordinary message skips the pending action. */
export const SKIP_ACTION_MESSAGE = 'Skip this action and continue.';

const STOP_WAIT_SECONDS = 30;
/** MAX_WAIT_SECONDS leaves a minute under the Codex tool timeout; downloads after the wait get half of it, the writes and locks the rest. */
const DOWNLOAD_GRACE_MS = 30000;
/** The sync lock wait and API reads of a call without a wait of its own. */
const SYNC_BUDGET_MS = 30000;
const MAX_TIMER_MS = (2 ** 31) - 1;
const LIST_PAGE_SIZE = 100;
const FIRST_LINE = /^[^\n]*/;

const clock = (ctx: BridgeContext): number => (ctx.timers?.now ?? Date.now)();

/** Every delegate, reply and confirm opens a turn; the async path hands out one MCP task handle per turn (design D2). */
function newTurn(ctx: BridgeContext, n: number): TaskTurn {
  return { n, started_at: localIsoString(new Date(clock(ctx))), seen_running: false, cancelled_at: null };
}

function sleeper(ctx: BridgeContext): ((ms: number) => Promise<void>) | undefined {
  const sleep = ctx.timers?.sleep;
  return sleep && ((ms) => sleep(ms, undefined));
}

/** Every target gets the files as content parts; local tasks also get the paths in the text (design D5). */
async function attachFiles(ctx: BridgeContext, target: 'local' | 'sandbox', prompt: string, files: readonly ResolvedAttachment[], record: TaskRecord): Promise<Message['content']> {
  if (files.length === 0) return prompt;
  const uploaded = await uploadAttachments(ctx.client, files, sleeper(ctx));
  appendArrayInPlace(record.attachments, uploaded.map(({ path: filePath, file_id, bytes }, i) => ({ path: filePath, file_id, bytes, ...(files[i].source && { source: files[i].source }) })));
  return withFileParts(target === 'local' ? withLocalPaths(prompt, files) : prompt, uploaded);
}

function firstLine(text: string): string {
  return (FIRST_LINE.exec(text)?.[0] ?? '').trim() || 'Untitled task';
}

const audit = (ctx: BridgeContext, action: AuditAction, record: TaskRecord) => appendAudit(ctx.paths, ctx.clientLabel, action, record);

/** `defaults.attachments` ride on every delegation, so rules files need no agent to remember them (design D5). */
async function defaultAttachments(ctx: BridgeContext): Promise<ResolvedAttachment[]> {
  const files = await resolveAttachments(ctx.config.defaults.attachments, 'defaults.attachments');
  for (let i = 0, len = files.length; i < len; i++) files[i].source = 'default';
  return files;
}

/** The working directory and, when it sits in a repository, the repository root; the worktree case already knows the root. */
async function rulesDirs(ctx: BridgeContext, dir: string, repo: string | null): Promise<string[]> {
  const root = repo ?? await repoRoot(dir, ctx.execFile).catch(() => null);
  return root && root !== dir ? [dir, root] : [dir];
}

function automaticAttachmentsNote(record: TaskRecord): string | undefined {
  if (currentTurn(record).n !== 1) return undefined;
  const parts: string[] = [];
  for (let i = 0, len = record.attachments.length; i < len; i++) {
    const { path: filePath, source } = record.attachments[i];
    if (source) parts.push(`${path.basename(filePath)} (${source === 'default' ? 'defaults.attachments' : path.dirname(filePath)})`);
  }
  return parts.length === 0 ? undefined : `Attached automatically: ${parts.join(', ')}.`;
}

/**
 * Validates a caller-supplied directory and returns its real path. Manus Desktop rejected a task
 * whose working directory went through the `/tmp` symlink while the `/private/tmp` form worked
 * (P2 smoke test), so symlinks are resolved before the path reaches the API.
 */
async function resolveDirectory(dir: string, name: string): Promise<string> {
  if (!path.isAbsolute(dir)) throw new BridgeError(`${name} must be an absolute path, got "${dir}".`);
  let real: string;
  try {
    real = await realpath(dir);
  } catch (error) {
    throw new BridgeError(`${name} does not exist: ${dir}`, { cause: error });
  }
  if ((await stat(real)).isDirectory()) return real;
  throw new BridgeError(`${name} is not a directory: ${dir}`);
}

/** `startEventId` is inclusive and cannot be combined with `cursor`, so only the first page carries it. */
async function fetchAllEvents(client: ManusClient, taskId: string, signal?: AbortSignal, startEventId?: string): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  let cursor: string | undefined;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- cursor pagination
    const page: ListMessagesResponse = await client.taskListMessages({ task_id: taskId, order: 'asc', verbose: true, limit: LIST_PAGE_SIZE, cursor, start_event_id: cursor ? undefined : startEventId }, signal);
    for (let i = 0, len = page.messages.length; i < len; i++) events.push(page.messages[i]);
    if (!page.has_more || !page.next_cursor) return events;
    cursor = page.next_cursor;
  }
}

/** The events on disk plus those from the newest one on, instead of the whole history again; all of it when Manus does not know that event. */
async function fetchNewEvents(client: ManusClient, taskId: string, dir: string, signal?: AbortSignal): Promise<TaskEvent[]> {
  const stored = await readRawEvents(dir);
  const newest = stored.at(-1)?.id;
  if (newest === undefined) return fetchAllEvents(client, taskId, signal);
  let fetched: TaskEvent[];
  try {
    fetched = await fetchAllEvents(client, taskId, signal, newest);
  } catch (error) {
    if (!(error instanceof ManusApiError) || (error.status !== 400 && error.status !== 404)) throw error;
    return fetchAllEvents(client, taskId, signal);
  }
  const known = new Set<string>();
  for (let i = 0, len = stored.length; i < len; i++) known.add(stored[i].id);
  for (let i = 0, len = fetched.length; i < len; i++) {
    if (!known.has(fetched[i].id)) stored.push(fetched[i]);
  }
  return stored;
}

export interface LoadedTask {
  dir: string,
  record: TaskRecord
}

/** A turn opened by delegate, reply or confirm. */
export interface StartedTurn {
  loaded: LoadedTask,
  /** Set when nothing new started, so there is nothing to wait for. */
  settled?: BridgeResult
}

export async function loadTask(ctx: BridgeContext, taskId: string): Promise<LoadedTask> {
  const dir = await findTaskDir(ctx.paths, taskId);
  if (!dir) throw new BridgeError(`No local record for task ${taskId}. Only tasks created through manus_delegate can be used here.`);
  return { dir, record: await readTaskRecord(dir) };
}

/** A real waiting state comes with a `status_update` event; `task.detail` alone also says `waiting` for a moment before `stopped`. */
export async function waitingConfirmed(ctx: BridgeContext, taskId: string, signal?: AbortSignal): Promise<boolean> {
  // The newest page is enough: only the latest status_update counts.
  const page = await ctx.client.taskListMessages({ task_id: taskId, order: 'desc', limit: LIST_PAGE_SIZE }, signal);
  return pendingWaiting(page.messages.toReversed()) !== undefined;
}

/** Shown when `task.detail` stays `waiting` without any event explaining why. */
const UNEXPLAINED_WAIT: Pending = {
  event_id: null,
  kind: 'takeover',
  requires_human: true,
  text: 'Manus is waiting but has not reported what for. Open the task in Manus to see.',
  options: [],
  input_schema: null
};

function pendingFromEnvelope(envelope: Envelope): Pending | null {
  if (!envelope.question) return null;
  return {
    event_id: null,
    kind: 'question',
    requires_human: envelope.question.requires_human,
    text: envelope.question.text,
    options: envelope.question.options,
    input_schema: null
  };
}

function pendingFromWaiting(events: readonly TaskEvent[], finalText: string | undefined): Pending | null {
  const waiting = pendingWaiting(events);
  if (!waiting) return null;
  const kind = classifyWaiting(waiting.waiting_for_event_type);
  const question = kind === 'question' ? finalAssistantMessage(events)?.assistant_message.question_expectation : undefined;
  return {
    event_id: waiting.waiting_for_event_id ?? null,
    kind,
    requires_human: kind !== 'question',
    text: waiting.waiting_description ?? finalText ?? waiting.waiting_for_event_type ?? '',
    options: question?.options ?? [],
    input_schema: waiting.confirm_input_schema ?? null
  };
}

interface BuiltResult {
  result: BridgeResult,
  /** Uncapped, with the final message: the content of `result.json`. */
  complete: BridgeResult,
  finalText: string | undefined
}

/** `fresh`: `allEvents` came from the API in this sync, not only from disk. */
function buildResult(ctx: BridgeContext, dir: string, record: TaskRecord, task: Task, allEvents: readonly TaskEvent[], full: boolean, fresh: boolean): BuiltResult {
  const turnEvents = currentTurnEvents(allEvents);
  const turnExtracted = structuredOutput(turnEvents);
  const turnEnvelope = turnExtracted?.success ? parseEnvelope(turnExtracted.value) : undefined;

  const turn = currentTurn(record);
  const turnElapsedMs = clock(ctx) - Date.parse(turn.started_at);
  // Right after sendMessage `task.detail` still shows the previous turn's stopped (P0 T11), and after confirmAction its waiting; a sync without the wait loop sees them too.
  const status = turn.n > 1 && !isActive(task) && !trustsTerminal(task, turn.seen_running, turnElapsedMs)
    ? 'running'
    : deriveStatus(task, turnEvents, turnEnvelope, turnElapsedMs);

  // Events on disk end at the last read, which may predate a turn opened since: a running turn would show the previous turn's answer.
  const stale = status === 'running' && !fresh;
  const events = stale ? [] : turnEvents;
  const extracted = stale ? undefined : turnExtracted;
  const envelope = stale ? undefined : turnEnvelope;
  const notes: string[] = [];
  if (extracted && !extracted.success) {
    notes.push(`Structured output extraction failed${extracted.error ? `: ${extracted.error}` : ''}; summary falls back to the final message.`);
  } else if (extracted && !envelope) {
    notes.push('Structured output did not match the bridge schema; summary falls back to the final message.');
  }
  const actual = parseAgentProfile(task.agent_profile);
  if (actual && actual.agent_profile !== record.agent_profile.requested) {
    notes.push(`Manus ran with the ${actual.agent_profile} profile instead of the requested ${record.agent_profile.requested}.`);
  }

  const finalText = finalAssistantMessage(events)?.assistant_message.content;
  let summary = envelope?.summary ?? finalText ?? '';
  const withFinalText = (text: string) => (finalText && finalText !== text ? `${text}\n\n---\n\n${finalText}` : text);
  if (status === 'failed') {
    const errorText = latestErrorText(events);
    if (errorText) {
      if (summary) notes.push(errorText);
      else summary = errorText;
    }
  }
  if (status === 'running' && !summary) summary = `Manus is ${task.status}.`;
  const automatic = automaticAttachmentsNote(record);
  if (automatic) notes.push(automatic);

  const pending = status === 'needs_input' && envelope
    ? pendingFromEnvelope(envelope)
    : (pendingFromWaiting(events, finalText) ?? (status === 'needs_takeover' ? UNEXPLAINED_WAIT : null));

  const result: BridgeResult = {
    status,
    task_id: record.task_id ?? task.id,
    task_url: record.task_url ?? task.task_url ?? null,
    task_dir: dir,
    target: record.target,
    working_directory: record.target === 'local' ? localWorkingDirectory(dir, record) : null,
    agent_profile: actual?.agent_profile ?? record.agent_profile.requested,
    effort: actual ? (actual.effort ?? null) : record.effort.requested,
    credits: task.credit_usage ?? record.credits,
    summary: full ? withFinalText(summary) : summary,
    result: envelope?.result ?? null,
    changed_files: envelope?.changed_files ?? [],
    artifacts: outputAttachments(events).map((attachment, i) => {
      const name = safeFileName(attachment, i);
      return { name, url: attachment.url ?? null, local_path: localPathOf(dir, record.outputs, attachment, name) };
    }),
    open_questions: envelope?.open_questions ?? [],
    pending: status === 'needs_input' || status === 'needs_confirmation' || status === 'needs_takeover' ? pending : null,
    notes,
    next: nextHint(status)
  };
  return { result: capResult(result, ctx.config.limits.max_return_chars), complete: { ...result, summary: withFinalText(summary) }, finalText };
}

interface SyncOptions {
  /** A `task.detail` already fetched by the wait loop. */
  task?: Task,
  /** Pull `task.listMessages`; otherwise reuse the events on disk. */
  fetchEvents: boolean,
  /** The wait loop accepted `task` as the turn's real state. */
  settled?: boolean,
  full?: boolean,
  extraNotes?: string[],
  /** `manus_download`: fetch these artifacts instead of the automatic set. */
  download?: DownloadRequest,
  /** The follower is done with the task. */
  clearFollower?: boolean,
  /** How long to wait for another holder of the task lock. */
  lockWaitMs?: number,
  /** Ends automatic downloads that would keep a tool call past its time. */
  downloadSignal?: AbortSignal,
  /** Ends the sync lock wait and the API reads that would keep a tool call past its time; the sync then fails with a SyncTimeoutError. */
  signal?: AbortSignal
}

/** A sync that ran out of the call's time. The task itself is unaffected. */
export class SyncTimeoutError extends BridgeError {
  override readonly name = 'SyncTimeoutError';
  constructor(taskId: string, options?: ErrorOptions) {
    super(`Task ${taskId} could not be synced within this call's time: Manus answered slowly or another sync held the task. The task is unaffected; read it again with manus_get.`, options);
  }
}

/** Refreshes the record from the API and writes the report files once the task is no longer running (design D14.6). */
export async function syncTask(ctx: BridgeContext, loaded: LoadedTask, options: SyncOptions): Promise<BridgeResult> {
  const taskId = loaded.record.task_id;
  if (!taskId) throw new BridgeError(`Task record ${loaded.record.short_id} has no task_id (status ${loaded.record.status}).`);

  // The API reads and downloads run under the sync lock only; the task lock is taken just for the write, so replies are not held up.
  const progress = { locked: false };
  try {
    return await syncUnderLock(ctx, loaded, taskId, options, progress);
  } catch (error) {
    // The signal cuts the sync lock wait; a lock timeout once inside (the task lock) is not the call's time running out.
    if (!progress.locked && error instanceof LockTimeoutError && options.signal?.aborted) throw new SyncTimeoutError(taskId, { cause: error });
    throw error;
  }
}

function syncUnderLock(ctx: BridgeContext, loaded: LoadedTask, taskId: string, options: SyncOptions, progress: { locked: boolean }): Promise<BridgeResult> {
  const { dir } = loaded;
  /** A read the signal cut short; other failures stay what they are. */
  const read = <T>(pending: Promise<T>): Promise<T> => pending.catch((error: unknown) => {
    throw options.signal?.aborted ? new SyncTimeoutError(taskId, { cause: error }) : error;
  });
  return withSyncLock(ctx.paths, loaded.record.short_id, async () => {
    progress.locked = true;
    for (;;) {
      // Other calls may have written the record since `loaded` was read: a newer sync, or a reply that opened a turn.
      // eslint-disable-next-line no-await-in-loop -- runs again only when a reply opened a turn during this sync
      const snapshot = await readTaskRecord(dir);
      // What the caller read belongs to the turn it watched; a turn opened meanwhile is read afresh.
      const sameTurn = currentTurn(snapshot).n === currentTurn(loaded.record).n;
      // A sync that ran since the caller loaded the record may have written a newer read than the caller's.
      const reuse = sameTurn && !syncedSince(loaded.record, snapshot);
      // eslint-disable-next-line no-await-in-loop -- see above
      const task = (reuse ? options.task : undefined) ?? (await read(ctx.client.taskDetail(taskId, options.signal))).task;
      // eslint-disable-next-line no-await-in-loop -- see above
      const fetched = options.fetchEvents || !isActive(task) ? await read(fetchNewEvents(ctx.client, taskId, dir, options.signal)) : undefined;
      let downloaded: DownloadOutcome | undefined;
      if (options.download) {
        // eslint-disable-next-line no-await-in-loop -- see above
        downloaded = await downloadArtifacts(ctx.client, dir, snapshot, fetched ?? await readRawEvents(dir), { ...options.download, signal: options.downloadSignal });
      } else if (!isActive(task) && snapshot.target === 'sandbox') {
        // eslint-disable-next-line no-await-in-loop -- see above
        downloaded = await autoDownload(ctx.client, dir, snapshot, currentTurnEvents(fetched ?? await readRawEvents(dir)), ctx.config.limits.auto_download_max_mb, options.downloadSignal);
      }

      let result: BridgeResult | undefined;
      try {
        // eslint-disable-next-line no-await-in-loop -- see above
        result = await withTaskLock(ctx.paths, snapshot.short_id, () => writeSync(ctx, loaded, snapshot, { task, fetched, downloaded, sameTurn }, options), options.lockWaitMs);
      } catch (error) {
        // eslint-disable-next-line no-await-in-loop -- runs once, before the error leaves
        if (downloaded) await removeAddedOutputs(dir, snapshot.outputs, downloaded.outputs);
        throw error;
      }
      if (result) return result;
    }
  }, options.lockWaitMs, options.signal);
}

/** `last_synced_at` has whole seconds, so the other fields a sync rewrites are compared too. */
function syncedSince(before: TaskRecord, after: TaskRecord): boolean {
  return after.last_synced_at !== before.last_synced_at || after.status !== before.status || after.event_cursor !== before.event_cursor || after.credits !== before.credits;
}

/** Results of `syncOrPeek` that wrote nothing: their round's result.json does not exist yet. */
const peeked = new WeakSet<BridgeResult>();

/**
 * A sync that another sync keeps waiting answers from a read-only look instead of failing: Manus may already
 * have acted (a task created, a message sent), and in manus_wait the other tasks' results ride on it.
 */
async function syncOrPeek(ctx: BridgeContext, loaded: LoadedTask, options: SyncOptions): Promise<BridgeResult> {
  try {
    return await syncTask(ctx, loaded, options);
  } catch (error) {
    if (!(error instanceof LockTimeoutError)) throw error;
  }
  const record = await readTaskRecord(loaded.dir);
  const taskId = record.task_id!;
  let built: BuiltResult;
  try {
    const { task } = await ctx.client.taskDetail(taskId, options.signal);
    built = buildResult(ctx, loaded.dir, record, task, await fetchAllEvents(ctx.client, taskId, options.signal), false, true);
  } catch (error) {
    if (options.signal?.aborted) throw new SyncTimeoutError(taskId, { cause: error });
    throw error;
  }
  built.result.notes.push('Another mcp-manus call is syncing this task, so result.json and the downloaded files are not written yet; wait with manus_wait or `mcp-manus wait <task_id>` for the full result.');
  peeked.add(built.result);
  return built.result;
}

interface SyncReads {
  task: Task,
  /** `task.listMessages`, when the sync pulled it. */
  fetched: TaskEvent[] | undefined,
  downloaded: DownloadOutcome | undefined,
  sameTurn: boolean
}

/** The locked half of `syncTask`; undefined when a reply opened a turn after `snapshot` was read, so the reads belong to the previous one. */
async function writeSync(ctx: BridgeContext, loaded: LoadedTask, snapshot: TaskRecord, reads: SyncReads, options: SyncOptions): Promise<BridgeResult | undefined> {
  const { dir } = loaded;
  const record = await readTaskRecord(dir);
  if (currentTurn(record).n !== currentTurn(snapshot).n) {
    // The files are on disk either way; listing them keeps the next pass from fetching them again.
    if (reads.downloaded) {
      record.outputs = reads.downloaded.outputs;
      await writeTaskRecord(dir, record);
    }
    return undefined;
  }
  loaded.record = record;
  const { task } = reads;
  if (task.status === 'running' || (reads.sameTurn && options.settled === true)) currentTurn(record).seen_running = true;
  if (options.clearFollower) record.follower = null;
  const events = reads.fetched ? await mergeNewEvents(dir, reads.fetched) : await readRawEvents(dir);

  const notes = options.extraNotes ? [...options.extraNotes] : [];
  if (reads.downloaded) {
    // Only syncs write outputs, and they run one at a time.
    record.outputs = reads.downloaded.outputs;
    appendArrayInPlace(notes, reads.downloaded.notes);
  }

  const built = buildResult(ctx, dir, record, task, events, options.full === true, reads.fetched !== undefined);
  // `complete` shares this array.
  appendArrayInPlace(built.result.notes, notes);

  // Before task.json, so `mcp-manus wait` never sees a settled status next to the previous round's result.json.
  if (built.result.status !== 'running') {
    await writeTaskOutputs(dir, {
      report: renderReport(record, built.result, built.finalText),
      result: `${JSON.stringify(built.complete, null, 2)}\n`,
      transcript: renderTranscript(record, events)
    });
  }

  record.status = built.result.status;
  record.agent_profile.actual = built.result.agent_profile;
  record.effort.actual = built.result.effort;
  record.credits = built.result.credits;
  record.last_synced_at = localIsoString(new Date());
  record.event_cursor = events.at(-1)?.id ?? record.event_cursor;
  await writeTaskRecord(dir, record);
  return built.result;
}

interface WaitAndSyncOptions extends WaitControls {
  requireRunningFirst: boolean,
  /** When the tool call began: uploads and sends before the wait count against `waitSeconds`. */
  startedAt: number
}

/** Downloads may run `DOWNLOAD_GRACE_MS` past the wait's deadline. A CLI wait can exceed the timer limit, where a delay would fire at once. */
function downloadSignal(ctx: BridgeContext, deadline: number): AbortSignal {
  const left = deadline + DOWNLOAD_GRACE_MS - clock(ctx);
  return left <= 0 ? AbortSignal.abort() : AbortSignal.timeout(Math.min(left, MAX_TIMER_MS));
}

/**
 * The sync lock wait and API reads after a wait end with the download grace, or `DEADLINE_READ_MS` from now when the
 * wait ran later than that. With the wait's last read (at most `DEADLINE_READ_MS` past the deadline) and a task lock
 * wait it keeps an 840 s wait under Codex's 900 s tool timeout.
 */
function syncSignal(ctx: BridgeContext, deadline: number): AbortSignal {
  return AbortSignal.timeout(Math.min(Math.max(deadline + DOWNLOAD_GRACE_MS - clock(ctx), DEADLINE_READ_MS), MAX_TIMER_MS));
}

async function waitAndSync(ctx: BridgeContext, loaded: LoadedTask, options: WaitAndSyncOptions): Promise<BridgeResult> {
  const taskId = loaded.record.task_id!;
  const deadline = options.startedAt + options.waitSeconds * 1000;
  let sync: SyncOptions = { fetchEvents: false };
  if (options.waitSeconds > 0) {
    sync = outcomeSync(await waitForTask({
      ...ctx.timers,
      client: ctx.client,
      taskId,
      deadline,
      requireRunningFirst: options.requireRunningFirst,
      confirmWaiting: (signal) => waitingConfirmed(ctx, taskId, signal),
      signal: options.signal,
      onProgress: options.onProgress
        ? (current, elapsedMs) => options.onProgress!(`${current?.status ?? 'starting'} for ${Math.round(elapsedMs / 1000)} s`)
        : undefined
    }));
  }
  const result = await syncOrPeek(ctx, loaded, { ...sync, downloadSignal: downloadSignal(ctx, deadline), signal: syncSignal(ctx, deadline) });
  if (result.status === 'running') ctx.follow?.(ctx, loaded);
  return result;
}

function describeCreateFailure(error: unknown, target: 'local' | 'sandbox'): BridgeError {
  if (target === 'local' && error instanceof ManusApiError && error.status === 403) {
    return new BridgeError(`Manus refused to run on this Mac (${error.message}). Grant remote-control access to this API key in Manus Desktop (Computer details > Manage active remote access > Add API key access), or use target=sandbox.`, { cause: error });
  }
  return new BridgeError(extractErrorMessage(error, false) ?? 'task.create failed', { cause: error });
}

/** Creates the task and its local record without waiting for it. */
export async function startDelegation(ctx: BridgeContext, input: DelegateInput): Promise<StartedTurn> {
  const isolation = input.isolation ?? ctx.config.defaults.isolation;
  const target = input.target ?? ctx.config.defaults.target;
  if (target === 'sandbox' && input.working_directory !== undefined) {
    throw new BridgeError('Sandbox tasks cannot use a local working_directory. Drop working_directory, or use target=local.');
  }
  if (isolation === 'worktree' && (target !== 'local' || input.working_directory === undefined)) {
    throw new BridgeError('isolation=worktree needs target=local and a working_directory inside a git repository.');
  }
  const depth = input.output_schema ? schemaDepth(input.output_schema) : 0;
  if (depth > MAX_RESULT_SCHEMA_DEPTH) {
    throw new BridgeError(`output_schema ${Number.isFinite(depth) ? `nests ${depth} levels` : 'refers back to itself through $ref, so it nests without limit'}; at most ${MAX_RESULT_SCHEMA_DEPTH} are allowed because the bridge wraps it in one more object.`);
  }
  const providedDirectory = input.working_directory === undefined ? null : await resolveDirectory(input.working_directory, 'working_directory');
  const repo = isolation === 'worktree' ? await repoRoot(providedDirectory!, ctx.execFile) : null;
  const files = mergeAttachments(
    await resolveAttachments(input.attachments ?? []),
    await defaultAttachments(ctx),
    target === 'local' && providedDirectory ? await findRulesFiles(await rulesDirs(ctx, providedDirectory, repo)) : []
  );

  const deviceId = target === 'local' ? resolveDeviceId(ctx.config, ctx.env) : null;
  if (target === 'local' && !deviceId) {
    throw new BridgeError('No device_id is configured, so local tasks are unavailable. Run `mcp-manus setup`, or use target=sandbox.');
  }

  let apiProfile: string;
  try {
    apiProfile = resolveAgentProfile(input, { agent_profile: ctx.config.defaults.agent_profile, effort: ctx.config.defaults.effort ?? undefined });
  } catch (error) {
    throw new BridgeError(extractErrorMessage(error, false) ?? 'invalid agent_profile', { cause: error });
  }
  const requested = parseAgentProfile(apiProfile)!;
  const { config } = ctx;

  const title = input.title ?? firstLine(input.prompt);
  const taskDir = await createTaskDirectory(ctx.paths, ctx.clientName, title);
  const record = newTaskRecord({
    short_id: taskDir.shortId,
    title,
    client: { name: ctx.clientName, version: ctx.clientVersion },
    created_at: localIsoString(taskDir.createdAt),
    target,
    working_directory: repo ? null : providedDirectory,
    isolation,
    agent_profile: { requested: requested.agent_profile, actual: null },
    effort: { requested: requested.effort ?? null, actual: null },
    output_schema: input.output_schema ?? null
  });
  let workingDirectory: string | null = null;
  if (target === 'local') {
    if (repo) {
      const branch = `manus/${taskDir.shortId}`;
      workingDirectory = await addWorktree(repo, branch, path.join(taskDir.dir, TASK_FILES.worktree), ctx.execFile);
      record.worktree = { repo, branch };
    } else if (providedDirectory) {
      workingDirectory = providedDirectory;
    } else {
      const workspace = path.join(taskDir.dir, TASK_FILES.workspace);
      await mkdir(workspace, { mode: 0o700 });
      workingDirectory = await realpath(workspace);
    }
  }
  await writeTaskRecord(taskDir.dir, record);

  const request: CreateTaskRequest = {
    message: {
      content: input.prompt,
      connectors: input.connectors,
      enable_skills: input.enable_skills,
      force_skills: input.force_skills,
      task_references: input.task_references
    },
    project_id: config.project_id ?? undefined,
    locale: input.locale ?? config.defaults.locale ?? undefined,
    interactive_mode: config.defaults.interactive_mode,
    share_visibility: input.share_visibility ?? config.defaults.share_visibility,
    agent_profile: apiProfile,
    title: `[${ctx.clientLabel}] ${title}`,
    structured_output_schema: buildEnvelopeSchema(input.output_schema),
    execution_environment: workingDirectory && deviceId
      ? { kind: 'device', device_id: deviceId, working_directory: workingDirectory }
      : { kind: 'sandbox' }
  };

  try {
    request.message.content = await attachFiles(ctx, target, input.prompt, files, record);
    const created = await ctx.client.taskCreate(request);
    record.task_id = created.task_id;
    record.task_url = created.task_url ?? null;
    record.status = 'running';
    record.turn = newTurn(ctx, 1);
  } catch (error) {
    record.status = 'create_failed';
    record.error = extractErrorMessage(error, false) ?? 'task.create failed';
    await writeTaskRecord(taskDir.dir, record);
    throw describeCreateFailure(error, target);
  }
  await writeTaskRecord(taskDir.dir, record);
  await appendIndex(ctx.paths, { task_id: record.task_id, dir: path.relative(ctx.paths.root, taskDir.dir), created_at: record.created_at });
  await audit(ctx, 'task.create', record);

  return { loaded: { dir: taskDir.dir, record } };
}

export async function digestTask(result: BridgeResult): Promise<TaskDigest> {
  const record = await readTaskRecord(result.task_dir);
  const digest = digestOf(result, record.title, record.output_schema);
  // result.json still holds an earlier round, or nothing.
  if (peeked.has(result)) digest.result_path = null;
  return digest;
}

export async function digestTasks(results: readonly BridgeResult[]): Promise<{ settled: string[], results: TaskDigest[] }> {
  const digests = await Promise.all(results.map(digestTask));
  const settled: string[] = [];
  for (let i = 0, len = digests.length; i < len; i++) {
    if (digests[i].status !== 'running') settled.push(digests[i].task_id);
  }
  return { settled, results: digests };
}

export async function createDelegation(ctx: BridgeContext, input: DelegateInput, controls: WaitControls): Promise<BridgeResult> {
  const startedAt = clock(ctx);
  const started = await startDelegation(ctx, input);
  return waitAndSync(ctx, started.loaded, { ...controls, requireRunningFirst: false, startedAt });
}

/** For a call with no wait of its own: the sync budget for its reads, and downloads that end where a longest wait's would, within a client's tool timeout. */
export function callLimits(ctx: BridgeContext): Pick<SyncOptions, 'signal' | 'downloadSignal'> {
  return { signal: AbortSignal.timeout(SYNC_BUDGET_MS), downloadSignal: downloadSignal(ctx, clock(ctx) + (MAX_WAIT_SECONDS * 1000)) };
}

export async function getTask(ctx: BridgeContext, taskId: string, detail: 'summary' | 'full'): Promise<BridgeResult> {
  return syncTask(ctx, await loadTask(ctx, taskId), { fetchEvents: true, full: detail === 'full', ...callLimits(ctx) });
}

export async function downloadTask(ctx: BridgeContext, input: DownloadInput): Promise<BridgeResult> {
  const loaded = await loadTask(ctx, input.task_id);
  const destDir = input.dest_dir === undefined ? undefined : await resolveDirectory(input.dest_dir, 'dest_dir');
  const result = await syncTask(ctx, loaded, { fetchEvents: true, download: { names: input.names, destDir }, ...callLimits(ctx) });
  await audit(ctx, 'download', loaded.record);
  return result;
}

/** A wait's last read is reused only when the wait settled on it; after an abort or the deadline it may predate a newer sync. */
export function outcomeSync(outcome: WaitOutcome): SyncOptions {
  return outcome.settled ? { task: outcome.task, fetchEvents: true, settled: true } : { fetchEvents: false };
}

/** A turn sent within the grace period and not seen running yet may still show the previous turn's status (P0 T11), counted from the turn start. */
export function staleTurnWait(record: TaskRecord, now: number): Pick<WaitForTaskOptions, 'requireRunningFirst' | 'startedAt'> {
  const turn = currentTurn(record);
  const turnStart = Date.parse(turn.started_at);
  const unconfirmed = turn.n > 1 && !turn.seen_running && now - turnStart < STALE_TERMINAL_GRACE_MS;
  return { requireRunningFirst: unconfirmed, startedAt: unconfirmed ? turnStart : undefined };
}

export async function waitForTasks(ctx: BridgeContext, taskIds: readonly string[], mode: 'any' | 'all', controls: WaitControls): Promise<BridgeResult[]> {
  const loaded = await Promise.all(taskIds.map((taskId) => loadTask(ctx, taskId)));
  const stopOthers = new AbortController();
  const onAbort = () => stopOthers.abort(controls.signal?.reason);
  controls.signal?.addEventListener('abort', onAbort, { once: true });
  const deadline = clock(ctx) + controls.waitSeconds * 1000;

  try {
    const outcomes = await Promise.all(loaded.map(async (entry) => {
      const outcome = await waitForTask({
        ...ctx.timers,
        client: ctx.client,
        taskId: entry.record.task_id!,
        deadline,
        ...staleTurnWait(entry.record, clock(ctx)),
        confirmWaiting: (signal) => waitingConfirmed(ctx, entry.record.task_id!, signal),
        signal: stopOthers.signal,
        onProgress: controls.onProgress
          ? (current, elapsedMs) => controls.onProgress!(`${entry.record.task_id}: ${current?.status ?? 'unknown'} for ${Math.round(elapsedMs / 1000)} s`)
          : undefined
      }).catch((error: unknown) => {
        // The call fails with this error; the other loops would keep polling until the deadline.
        stopOthers.abort();
        throw new BridgeError(`${entry.record.task_id}: ${describeError(error)}`, { cause: error });
      });
      if (mode === 'any' && outcome.settled) stopOthers.abort();
      return outcome;
    }));
    const signal = syncSignal(ctx, deadline);
    const results = await Promise.all(loaded.map((entry, i) => syncOrPeek(ctx, entry, { ...outcomeSync(outcomes[i]), downloadSignal: downloadSignal(ctx, deadline), signal })));
    for (let i = 0, len = results.length; i < len; i++) {
      if (results[i].status === 'running') ctx.follow?.(ctx, loaded[i]);
    }
    return results;
  } finally {
    controls.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Sends the turn's message and opens the turn under the task lock: a lock timeout fails before anything reaches
 * Manus, and the turn lands on the record on disk, which a sync may have written since `loaded` was read.
 * `send` returns false when Manus started no turn; `apply` sets this call's own changes on the record.
 */
async function openTurn(ctx: BridgeContext, loaded: LoadedTask, send: () => Promise<boolean>, apply?: (record: TaskRecord) => void): Promise<boolean> {
  return withTaskLock(ctx.paths, loaded.record.short_id, async () => {
    if (!(await send())) return false;
    const record = await readTaskRecord(loaded.dir);
    apply?.(record);
    record.status = 'running';
    record.turn = newTurn(ctx, currentTurn(record).n + 1);
    await writeTaskRecord(loaded.dir, record);
    loaded.record = record;
    return true;
  });
}

export async function startReply(ctx: BridgeContext, input: ReplyInput): Promise<StartedTurn> {
  const loaded = await loadTask(ctx, input.task_id);
  const { record } = loaded;
  const files = await resolveAttachments(input.attachments ?? []);

  let agentProfile: string | undefined;
  let requested: ParsedAgentProfile | undefined;
  if (input.agent_profile !== undefined || input.effort !== undefined) {
    try {
      agentProfile = resolveAgentProfile(input, { agent_profile: record.agent_profile.requested, effort: record.effort.requested ?? undefined });
    } catch (error) {
      throw new BridgeError(extractErrorMessage(error, false) ?? 'invalid agent_profile', { cause: error });
    }
    requested = parseAgentProfile(agentProfile)!;
  }

  // Uploads run before the lock is taken; only the entries they add are recorded.
  const attachedBefore = record.attachments.length;
  const content = await attachFiles(ctx, record.target, input.message, files, record);
  const added = record.attachments.slice(attachedBefore);
  await openTurn(ctx, loaded, async () => {
    await ctx.client.taskSendMessage({
      task_id: input.task_id,
      message: { content },
      agent_profile: agentProfile,
      structured_output_schema: buildEnvelopeSchema(record.output_schema ?? undefined)
    });
    return true;
  }, (current) => {
    appendArrayInPlace(current.attachments, added);
    if (requested) {
      current.agent_profile.requested = requested.agent_profile;
      current.effort.requested = requested.effort ?? null;
    }
  });
  await audit(ctx, 'task.sendMessage', loaded.record);

  return { loaded };
}

export async function replyToTask(ctx: BridgeContext, input: ReplyInput, controls: WaitControls): Promise<BridgeResult> {
  const startedAt = clock(ctx);
  const started = await startReply(ctx, input);
  return waitAndSync(ctx, started.loaded, { ...controls, requireRunningFirst: true, startedAt });
}

export async function startConfirm(ctx: BridgeContext, input: ConfirmInput): Promise<StartedTurn> {
  const loaded = await loadTask(ctx, input.task_id);

  const opened = await openTurn(ctx, loaded, async () => {
    if (input.decision === 'approve') {
      const response = await ctx.client.taskConfirmAction({ task_id: input.task_id, event_id: input.event_id, input: input.input });
      return response.confirmed !== false;
    }
    await ctx.client.taskSendMessage({
      task_id: input.task_id,
      message: { content: SKIP_ACTION_MESSAGE },
      structured_output_schema: buildEnvelopeSchema(loaded.record.output_schema ?? undefined)
    });
    return true;
  });
  if (!opened) {
    const settled = await syncTask(ctx, loaded, {
      fetchEvents: true,
      extraNotes: ['Manus did not consume the confirmation input; the action is still pending. Check pending.input_schema and try again, or reject.']
    });
    return { loaded, settled };
  }
  await audit(ctx, input.decision === 'approve' ? 'task.confirmAction' : 'task.sendMessage', loaded.record);

  return { loaded };
}

export async function confirmTask(ctx: BridgeContext, input: ConfirmInput, controls: WaitControls): Promise<BridgeResult> {
  const startedAt = clock(ctx);
  const started = await startConfirm(ctx, input);
  return started.settled ?? waitAndSync(ctx, started.loaded, { ...controls, requireRunningFirst: true, startedAt });
}

export async function stopTask(ctx: BridgeContext, taskId: string): Promise<BridgeResult> {
  const startedAt = clock(ctx);
  const loaded = await loadTask(ctx, taskId);
  await ctx.client.taskStop(taskId);
  await audit(ctx, 'task.stop', loaded.record);
  return waitAndSync(ctx, loaded, { waitSeconds: STOP_WAIT_SECONDS, requireRunningFirst: false, startedAt });
}

export interface DeleteOutcome {
  task_id: string,
  deleted: boolean,
  /** The task was already gone from Manus (HTTP 404); the local record is marked all the same. */
  already_gone: boolean,
  task_dir: string
}

/** Removes the task from Manus; the local record and its files stay, marked with `deleted_at` (design D8). */
export async function deleteTask(ctx: BridgeContext, taskId: string): Promise<DeleteOutcome> {
  const loaded = await loadTask(ctx, taskId);
  let alreadyGone = false;
  try {
    await ctx.client.taskDelete(taskId);
  } catch (error) {
    if (!(error instanceof ManusApiError) || error.status !== 404) throw error;
    alreadyGone = true;
  }
  await withTaskLock(ctx.paths, loaded.record.short_id, async () => {
    // Another call may have written the record during task.delete.
    const record = await readTaskRecord(loaded.dir);
    record.deleted_at = localIsoString(new Date(clock(ctx)));
    await writeTaskRecord(loaded.dir, record);
    loaded.record = record;
  });
  await audit(ctx, 'task.delete', loaded.record);
  return { task_id: taskId, deleted: true, already_gone: alreadyGone, task_dir: loaded.dir };
}

export interface Catalog {
  connectors: Array<{ id: string, name: string | null, type: string | null, category: string | null, description: string | null }>,
  skills: Array<{ id: string, name: string | null, owner_type: string | null, description: string | null }>,
  agent_profiles: readonly string[],
  efforts: readonly string[],
  defaults: BridgeConfig['defaults'],
  local_target_available: boolean,
  /** The mcp-manus version serving this catalog. */
  version: string
}

export async function catalog(ctx: BridgeContext): Promise<Catalog> {
  const [connectors, skills] = await Promise.all([ctx.client.connectorList(), ctx.client.skillList(ctx.config.project_id ?? undefined)]);
  return {
    connectors: connectors.data.map((connector) => ({
      id: connector.id,
      name: connector.name ?? null,
      type: connector.type ?? null,
      category: connector.category ?? null,
      description: connector.description ?? null
    })),
    skills: skills.data.map((skill) => ({
      id: skill.id,
      name: skill.name ?? null,
      owner_type: skill.owner_type ?? null,
      description: skill.description ?? null
    })),
    agent_profiles: ['lite', 'standard', 'max'],
    efforts: ['medium', 'high', 'extra', 'ultra'],
    defaults: ctx.config.defaults,
    local_target_available: resolveDeviceId(ctx.config, ctx.env) !== null,
    version: PACKAGE_VERSION
  };
}
