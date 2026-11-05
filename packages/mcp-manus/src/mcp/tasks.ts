import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { ManusApiError } from 'manus-api';
import type { Task } from 'manus-api';
import { z } from 'zod';
import { BridgeError, callLimits, digestTask, loadTask, SyncTimeoutError, syncTask, waitingConfirmed } from '../bridge/delegate';
import type { BridgeContext, LoadedTask } from '../bridge/delegate';
import { isActive, NOT_FOUND_GRACE_MS, STALE_TERMINAL_GRACE_MS, trustsTerminal } from '../bridge/poll';
import type { BridgeResult } from '../bridge/result';
import { describeError } from '../errors';
import { localIsoString } from '../records/layout';
import { currentTurn, LockTimeoutError, readTaskRecord, withTaskLock, writeTaskRecord } from '../records/task-record';
import type { TaskRecord, TaskTurn } from '../records/task-record';

/** MCP Tasks extension (SEP-2663), served to clients that declare it on the request (design D3). */
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';

/** Poll cadence asked of the client (design D11). */
const POLL_INTERVAL_MS = 10000;
const SLOW_POLL_INTERVAL_MS = 30000;
const SLOW_POLL_AFTER_MS = 600000;

const HANDLE = /^manus-(.+)-(\d+)$/;

type McpTaskStatus = 'working' | 'completed' | 'failed' | 'cancelled';

interface McpTask {
  taskId: string,
  status: McpTaskStatus,
  statusMessage?: string,
  createdAt: string,
  lastUpdatedAt: string,
  ttlMs: null,
  pollIntervalMs: number
}

/** The index signature matches the SDK's result type for explicit-schema handlers. */
interface GetTaskResult extends McpTask {
  [key: string]: unknown,
  resultType: 'complete',
  result?: CallToolResult,
  error?: { code: number, message: string }
}

export type BridgeContextOf = (ctx: ServerContext) => Promise<BridgeContext>;

/** Whether this request may be answered with a task handle: the client declared the extension in its per-request capabilities. */
export function clientWantsTask(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return capabilities?.extensions !== undefined && TASKS_EXTENSION in capabilities.extensions;
}

/** Every tool result goes out twice: as JSON text for clients that ignore `structuredContent`, and structured (design 6.5). */
export function toolResultOf(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value };
}

/** `manus-<task_id>-<turn>`: one handle per turn, because a reply or confirm starts a new MCP task for the same Manus task (design D2). */
export function taskHandleId(taskId: string, turn: number): string {
  return `manus-${taskId}-${turn}`;
}

/** `-32602` is what Claude Code reads as "unknown task id". */
function unknownTask(handle: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown task ${handle}`);
}

/** Any other error makes Claude Code keep polling, so transient API failures never end the task. */
function transient(error: unknown): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InternalError, describeError(error));
}

function parseHandle(handle: string): { taskId: string, turn: number } {
  const match = HANDLE.exec(handle);
  if (!match) throw unknownTask(handle);
  return { taskId: match[1], turn: Number(match[2]) };
}

function mcpTask(handle: string, turn: TaskTurn, status: McpTaskStatus, lastUpdatedAt: string, elapsedMs: number, statusMessage?: string): McpTask {
  return {
    taskId: handle,
    status,
    ...statusMessage !== undefined && { statusMessage },
    createdAt: turn.started_at,
    lastUpdatedAt,
    ttlMs: null,
    pollIntervalMs: elapsedMs >= SLOW_POLL_AFTER_MS ? SLOW_POLL_INTERVAL_MS : POLL_INTERVAL_MS
  };
}

/** The `tools/call` answer of the async path: a CreateTaskResult for the record's current turn. */
export function taskHandle(record: TaskRecord): CallToolResult {
  const turn = currentTurn(record);
  return {
    content: [],
    resultType: 'task',
    ...mcpTask(taskHandleId(record.task_id!, turn.n), turn, 'working', turn.started_at, 0, 'starting')
  };
}

const clock = (ctx: BridgeContext): number => (ctx.timers?.now ?? Date.now)();

async function loadHandle(ctx: BridgeContext, handle: string): Promise<LoadedTask> {
  const { taskId, turn } = parseHandle(handle);
  let loaded: LoadedTask;
  try {
    loaded = await loadTask(ctx, taskId);
  } catch (error) {
    if (error instanceof BridgeError) throw unknownTask(handle);
    throw error;
  }
  if (turn > currentTurn(loaded.record).n) throw unknownTask(handle);
  return loaded;
}

/**
 * `tasks/get` is stateless across processes: the record on disk plus `task.detail` decide the
 * state, so a resumed Claude Code session gets its answer from a fresh process (design D2).
 * Only the current turn is tracked; a handle of an earlier turn reports the current state.
 */
/** Updates turn `n` on the record on disk, under the lock; a turn a reply opened since the handle's record was read is left alone. */
async function updateTurn(ctx: BridgeContext, loaded: LoadedTask, n: number, update: (turn: TaskTurn) => void | Promise<void>): Promise<void> {
  await withTaskLock(ctx.paths, loaded.record.short_id, async () => {
    const record = await readTaskRecord(loaded.dir);
    const turn = currentTurn(record);
    if (turn.n !== n) return;
    await update(turn);
    record.turn = turn;
    await writeTaskRecord(loaded.dir, record);
  });
}

export async function getTaskState(ctx: BridgeContext, handle: string): Promise<GetTaskResult> {
  const loaded = await loadHandle(ctx, handle);
  const { record } = loaded;
  const turn = currentTurn(record);
  if (turn.cancelled_at) return { resultType: 'complete', ...mcpTask(handle, turn, 'cancelled', turn.cancelled_at, 0, 'Stopped on request.') };

  const taskId = record.task_id!;
  const now = clock(ctx);
  const nowIso = localIsoString(new Date(now));
  const elapsed = now - Date.parse(turn.started_at);
  const working = (statusMessage: string): GetTaskResult => ({ resultType: 'complete', ...mcpTask(handle, turn, 'working', nowIso, elapsed, statusMessage) });
  const failed = (message: string): GetTaskResult => ({
    resultType: 'complete',
    ...mcpTask(handle, turn, 'failed', nowIso, elapsed, message),
    error: { code: ProtocolErrorCode.InternalError, message }
  });

  let task: Task;
  try {
    task = (await ctx.client.taskDetail(taskId)).task;
  } catch (error) {
    if (error instanceof ManusApiError && error.status === 404) {
      return elapsed < NOT_FOUND_GRACE_MS ? working('starting') : failed('The task no longer exists in Manus.');
    }
    throw transient(error);
  }

  if (task.status === 'running' && !turn.seen_running) {
    turn.seen_running = true;
    // Only saves a later call a step, so a busy lock must not fail tasks/get.
    await updateTurn(ctx, loaded, turn.n, (current) => {
      current.seen_running = true;
    }).catch((error: unknown) => {
      if (!(error instanceof LockTimeoutError)) throw error;
    });
  }
  const statusMessage = `${task.status} for ${Math.round(elapsed / 1000)} s`;
  if (isActive(task) || !trustsTerminal(task, turn.seen_running, elapsed)) return working(statusMessage);
  if (task.status === 'waiting' && elapsed < STALE_TERMINAL_GRACE_MS && !(await waitingConfirmed(ctx, taskId))) return working(statusMessage);

  let result: BridgeResult;
  try {
    result = await syncTask(ctx, loaded, { task, fetchEvents: true, ...callLimits(ctx) });
  } catch (error) {
    // Another sync of this task is still running, or Manus answered slowly; a later call has the answer.
    if (error instanceof LockTimeoutError || error instanceof SyncTimeoutError) return working(statusMessage);
    if (error instanceof BridgeError) return failed(error.message);
    throw transient(error);
  }
  // The sync reads the record again: a reply that opened a turn during this call is synced instead, and is still running.
  if (result.status === 'running') return working(statusMessage);
  return { resultType: 'complete', ...mcpTask(handle, turn, 'completed', nowIso, elapsed), result: toolResultOf(await digestTask(result)) };
}

/** Stops the Manus task when it is still working, and marks the turn so later `tasks/get` calls report `cancelled`. */
export async function cancelTask(ctx: BridgeContext, handle: string): Promise<void> {
  const loaded = await loadHandle(ctx, handle);
  const taskId = loaded.record.task_id!;
  const turn = currentTurn(loaded.record);
  if (turn.cancelled_at) return;
  // task.stop runs under the lock, so a busy lock fails before anything reaches Manus.
  await updateTurn(ctx, loaded, turn.n, async (current) => {
    if (current.cancelled_at) return;
    try {
      const { task } = await ctx.client.taskDetail(taskId);
      if (isActive(task)) await ctx.client.taskStop(taskId);
    } catch (error) {
      if (!(error instanceof ManusApiError) || error.status !== 404) throw transient(error);
    }
    current.cancelled_at = localIsoString(new Date(clock(ctx)));
  });
}

const taskParams = z.object({ taskId: z.string().min(1) });

async function contextFor(bridgeContext: BridgeContextOf, ctx: ServerContext): Promise<BridgeContext> {
  try {
    return await bridgeContext(ctx);
  } catch (error) {
    throw transient(error);
  }
}

/** The extension's methods are not spec methods on 2026-07-28, so they need the explicit-schema registration. */
export function registerTaskHandlers(server: McpServer, bridgeContext: BridgeContextOf): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
  server.server.setRequestHandler('tasks/get', { params: taskParams }, async (params, ctx) => getTaskState(await contextFor(bridgeContext, ctx), params.taskId));
  server.server.setRequestHandler('tasks/cancel', { params: taskParams }, async (params, ctx) => {
    await cancelTask(await contextFor(bridgeContext, ctx), params.taskId);
    return {};
  });
}
