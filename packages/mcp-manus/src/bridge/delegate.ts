import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { extractErrorMessage } from 'foxts/extract-error-message';
import { appendArrayInPlace } from 'foxts/append-array-in-place';
import { finalAssistantMessage, ManusApiError, outputAttachments, parseAgentProfile, pendingWaiting, structuredOutput } from 'manus-api';
import type { CreateTaskRequest, ListMessagesResponse, ManusClient, Message, Task, TaskEvent } from 'manus-api';
import { resolveAgentProfile } from '../agent-profile';
import { resolveDeviceId } from '../config/config';
import { BridgeError } from '../errors';
import type { BridgeConfig } from '../config/config';
import { PACKAGE_VERSION } from '../guidance';
import type { BridgePaths } from '../config/paths';
import { localIsoString, TASK_FILES } from '../records/layout';
import type { ClientName } from '../records/layout';
import { renderReport, renderTranscript } from '../records/render';
import {
  appendIndex, createTaskDirectory, currentTurn, findTaskDir, localWorkingDirectory, mergeNewEvents, newTaskRecord, readRawEvents, readTaskRecord,
  withTaskLock, writeTaskOutputs, writeTaskRecord
} from '../records/task-record';
import type { TaskRecord, TaskTurn } from '../records/task-record';
import { appendAudit } from '../records/audit';
import type { AuditAction } from '../records/audit';
import type { Logger } from '../records/logs';
import type { ExecFile } from '../credentials/exec';
import { findRulesFiles, mergeAttachments, resolveAttachments, uploadAttachments, withFileParts, withLocalPaths } from './attachments';
import type { ResolvedAttachment } from './attachments';
import { autoDownload, downloadArtifacts, localPathOf, safeFileName } from './downloads';
import type { DownloadRequest } from './downloads';
import { buildEnvelopeSchema, MAX_RESULT_SCHEMA_DEPTH, parseEnvelope, schemaDepth } from './envelope';
import type { Envelope } from './envelope';
import type { ConfirmInput, DelegateInput, DownloadInput, ReplyInput } from './params';
import { isActive, STALE_TERMINAL_GRACE_MS, trustsTerminal, waitForTask } from './poll';
import type { WaitForTaskOptions } from './poll';
import { capResult, digestOf, nextHint } from './result';
import type { BridgeResult, Pending, TaskDigest } from './result';
import { classifyWaiting, deriveStatus, latestErrorText } from './status';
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

async function fetchAllEvents(client: ManusClient, taskId: string): Promise<TaskEvent[]> {
  const events: TaskEvent[] = [];
  let cursor: string | undefined;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- cursor pagination
    const page: ListMessagesResponse = await client.taskListMessages({ task_id: taskId, order: 'asc', verbose: true, limit: LIST_PAGE_SIZE, cursor });
    for (let i = 0, len = page.messages.length; i < len; i++) events.push(page.messages[i]);
    if (!page.has_more || !page.next_cursor) return events;
    cursor = page.next_cursor;
  }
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
export async function waitingConfirmed(ctx: BridgeContext, taskId: string): Promise<boolean> {
  return pendingWaiting(await fetchAllEvents(ctx.client, taskId)) !== undefined;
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

function buildResult(ctx: BridgeContext, dir: string, record: TaskRecord, task: Task, events: readonly TaskEvent[], full: boolean): BuiltResult {
  const notes: string[] = [];
  const extracted = structuredOutput(events);
  const envelope = extracted?.success ? parseEnvelope(extracted.value) : undefined;
  if (extracted && !extracted.success) {
    notes.push(`Structured output extraction failed${extracted.error ? `: ${extracted.error}` : ''}; summary falls back to the final message.`);
  } else if (extracted && !envelope) {
    notes.push('Structured output did not match the bridge schema; summary falls back to the final message.');
  }

  const turn = currentTurn(record);
  const turnElapsedMs = clock(ctx) - Date.parse(turn.started_at);
  // Right after sendMessage `task.detail` still shows the previous turn's stopped (P0 T11); a sync without the wait loop sees it too.
  const status = turn.n > 1 && task.status === 'stopped' && !trustsTerminal(task, turn.seen_running, turnElapsedMs)
    ? 'running'
    : deriveStatus(task, events, envelope, turnElapsedMs);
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
  download?: DownloadRequest
}

/** Refreshes the record from the API and writes the report files once the task is no longer running (design D14.6). */
export async function syncTask(ctx: BridgeContext, loaded: LoadedTask, options: SyncOptions): Promise<BridgeResult> {
  const { dir, record } = loaded;
  const taskId = record.task_id;
  if (!taskId) throw new BridgeError(`Task record ${record.short_id} has no task_id (status ${record.status}).`);

  return withTaskLock(ctx.paths, record.short_id, async () => {
    const task = options.task ?? (await ctx.client.taskDetail(taskId)).task;
    if (task.status === 'running' || options.settled === true) currentTurn(record).seen_running = true;
    const events = options.fetchEvents || !isActive(task)
      ? await mergeNewEvents(dir, await fetchAllEvents(ctx.client, taskId))
      : await readRawEvents(dir);

    const notes = options.extraNotes ? [...options.extraNotes] : [];
    if (options.download) {
      const fetched = await downloadArtifacts(ctx.client, dir, record, events, options.download);
      record.outputs = fetched.outputs;
      appendArrayInPlace(notes, fetched.notes);
    } else if (!isActive(task) && record.target === 'sandbox') {
      const fetched = await autoDownload(ctx.client, dir, record, events, ctx.config.limits.auto_download_max_mb);
      record.outputs = fetched.outputs;
      appendArrayInPlace(notes, fetched.notes);
    }

    const built = buildResult(ctx, dir, record, task, events, options.full === true);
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
  });
}

interface WaitAndSyncOptions extends WaitControls {
  requireRunningFirst: boolean
}

async function waitAndSync(ctx: BridgeContext, loaded: LoadedTask, options: WaitAndSyncOptions): Promise<BridgeResult> {
  const taskId = loaded.record.task_id!;
  let task: Task | undefined;
  let settled = false;
  if (options.waitSeconds > 0) {
    const outcome = await waitForTask({
      ...ctx.timers,
      client: ctx.client,
      taskId,
      deadline: clock(ctx) + options.waitSeconds * 1000,
      requireRunningFirst: options.requireRunningFirst,
      confirmWaiting: () => waitingConfirmed(ctx, taskId),
      signal: options.signal,
      onProgress: options.onProgress
        ? (current, elapsedMs) => options.onProgress!(`${current?.status ?? 'starting'} for ${Math.round(elapsedMs / 1000)} s`)
        : undefined
    });
    task = outcome.task;
    settled = outcome.settled;
  }
  const result = await syncTask(ctx, loaded, { task, fetchEvents: false, settled });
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
  if (input.output_schema && schemaDepth(input.output_schema) > MAX_RESULT_SCHEMA_DEPTH) {
    throw new BridgeError(`output_schema nests ${schemaDepth(input.output_schema)} levels; at most ${MAX_RESULT_SCHEMA_DEPTH} are allowed because the bridge wraps it in one more object.`);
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
  return digestOf(result, record.title, record.output_schema);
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
  const started = await startDelegation(ctx, input);
  return waitAndSync(ctx, started.loaded, { ...controls, requireRunningFirst: false });
}

export async function getTask(ctx: BridgeContext, taskId: string, detail: 'summary' | 'full'): Promise<BridgeResult> {
  return syncTask(ctx, await loadTask(ctx, taskId), { fetchEvents: true, full: detail === 'full' });
}

export async function downloadTask(ctx: BridgeContext, input: DownloadInput): Promise<BridgeResult> {
  const loaded = await loadTask(ctx, input.task_id);
  const destDir = input.dest_dir === undefined ? undefined : await resolveDirectory(input.dest_dir, 'dest_dir');
  const result = await syncTask(ctx, loaded, { fetchEvents: true, download: { names: input.names, destDir } });
  await audit(ctx, 'download', loaded.record);
  return result;
}

export async function waitForTasks(ctx: BridgeContext, taskIds: readonly string[], mode: 'any' | 'all', controls: WaitControls): Promise<BridgeResult[]> {
  const loaded = await Promise.all(taskIds.map((taskId) => loadTask(ctx, taskId)));
  const stopOthers = new AbortController();
  const onAbort = () => stopOthers.abort(controls.signal?.reason);
  controls.signal?.addEventListener('abort', onAbort, { once: true });
  const deadline = clock(ctx) + controls.waitSeconds * 1000;

  try {
    const outcomes = await Promise.all(loaded.map(async (entry) => {
      const turn = currentTurn(entry.record);
      const outcome = await waitForTask({
        ...ctx.timers,
        client: ctx.client,
        taskId: entry.record.task_id!,
        deadline,
        // A later turn sent within the grace period and not seen running yet may still show the previous turn's stop (P0 T11).
        requireRunningFirst: turn.n > 1 && !turn.seen_running && clock(ctx) - Date.parse(turn.started_at) < STALE_TERMINAL_GRACE_MS,
        confirmWaiting: () => waitingConfirmed(ctx, entry.record.task_id!),
        signal: stopOthers.signal,
        onProgress: controls.onProgress
          ? (current, elapsedMs) => controls.onProgress!(`${entry.record.task_id}: ${current?.status ?? 'unknown'} for ${Math.round(elapsedMs / 1000)} s`)
          : undefined
      });
      if (mode === 'any' && outcome.settled) stopOthers.abort();
      return outcome;
    }));
    const results = await Promise.all(loaded.map((entry, i) => syncTask(ctx, entry, { task: outcomes[i].task, fetchEvents: outcomes[i].settled, settled: outcomes[i].settled })));
    for (let i = 0, len = results.length; i < len; i++) {
      if (results[i].status === 'running') ctx.follow?.(ctx, loaded[i]);
    }
    return results;
  } finally {
    controls.signal?.removeEventListener('abort', onAbort);
  }
}

export async function startReply(ctx: BridgeContext, input: ReplyInput): Promise<StartedTurn> {
  const loaded = await loadTask(ctx, input.task_id);
  const { record } = loaded;
  const files = await resolveAttachments(input.attachments ?? []);

  let agentProfile: string | undefined;
  if (input.agent_profile !== undefined || input.effort !== undefined) {
    try {
      agentProfile = resolveAgentProfile(input, { agent_profile: record.agent_profile.requested, effort: record.effort.requested ?? undefined });
    } catch (error) {
      throw new BridgeError(extractErrorMessage(error, false) ?? 'invalid agent_profile', { cause: error });
    }
    const requested = parseAgentProfile(agentProfile)!;
    record.agent_profile.requested = requested.agent_profile;
    record.effort.requested = requested.effort ?? null;
  }

  await ctx.client.taskSendMessage({
    task_id: input.task_id,
    message: { content: await attachFiles(ctx, record.target, input.message, files, record) },
    agent_profile: agentProfile,
    structured_output_schema: buildEnvelopeSchema(record.output_schema ?? undefined)
  });
  record.status = 'running';
  record.turn = newTurn(ctx, currentTurn(record).n + 1);
  await writeTaskRecord(loaded.dir, record);
  await audit(ctx, 'task.sendMessage', record);

  return { loaded };
}

export async function replyToTask(ctx: BridgeContext, input: ReplyInput, controls: WaitControls): Promise<BridgeResult> {
  const started = await startReply(ctx, input);
  return waitAndSync(ctx, started.loaded, { ...controls, requireRunningFirst: true });
}

export async function startConfirm(ctx: BridgeContext, input: ConfirmInput): Promise<StartedTurn> {
  const loaded = await loadTask(ctx, input.task_id);

  if (input.decision === 'approve') {
    const response = await ctx.client.taskConfirmAction({ task_id: input.task_id, event_id: input.event_id, input: input.input });
    if (response.confirmed === false) {
      const settled = await syncTask(ctx, loaded, {
        fetchEvents: true,
        extraNotes: ['Manus did not consume the confirmation input; the action is still pending. Check pending.input_schema and try again, or reject.']
      });
      return { loaded, settled };
    }
  } else {
    await ctx.client.taskSendMessage({
      task_id: input.task_id,
      message: { content: SKIP_ACTION_MESSAGE },
      structured_output_schema: buildEnvelopeSchema(loaded.record.output_schema ?? undefined)
    });
  }
  loaded.record.status = 'running';
  loaded.record.turn = newTurn(ctx, currentTurn(loaded.record).n + 1);
  await writeTaskRecord(loaded.dir, loaded.record);
  await audit(ctx, input.decision === 'approve' ? 'task.confirmAction' : 'task.sendMessage', loaded.record);

  return { loaded };
}

export async function confirmTask(ctx: BridgeContext, input: ConfirmInput, controls: WaitControls): Promise<BridgeResult> {
  const started = await startConfirm(ctx, input);
  return started.settled ?? waitAndSync(ctx, started.loaded, { ...controls, requireRunningFirst: true });
}

export async function stopTask(ctx: BridgeContext, taskId: string): Promise<BridgeResult> {
  const loaded = await loadTask(ctx, taskId);
  await ctx.client.taskStop(taskId);
  await audit(ctx, 'task.stop', loaded.record);
  return waitAndSync(ctx, loaded, { waitSeconds: STOP_WAIT_SECONDS, requireRunningFirst: false });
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
    loaded.record.deleted_at = localIsoString(new Date(clock(ctx)));
    await writeTaskRecord(loaded.dir, loaded.record);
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
