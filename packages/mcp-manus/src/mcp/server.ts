import { asyncNoop } from 'foxts/noop';
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import { ManusApiError } from 'manus-api';
import { z } from 'zod';
import { BridgeError, catalog, confirmTask, createDelegation, deleteTask, digestTask, digestTasks, downloadTask, getTask, replyToTask, startConfirm, startDelegation, startReply, stopTask, waitForTasks } from '../bridge/delegate';
import type { BridgeContext, StartedTurn, WaitControls } from '../bridge/delegate';
import { confirmInputSchema, delegateInputSchema, deleteInputSchema, downloadInputSchema, getInputSchema, helpInputSchema, replyInputSchema, stopInputSchema, waitInputSchema } from '../bridge/params';
import { bridgeResultSchema, taskDigestListSchema } from '../bridge/result';
import { describeError } from '../errors';
import { helpText, INSTRUCTIONS, PACKAGE_VERSION } from '../guidance';
import type { ContextFactory, McpClientInfo } from './context';
import { clientWantsTask, registerTaskHandlers, taskHandle, toolResultOf } from './tasks';
import { literal } from 'foxts/literal';

export const SERVER_NAME = 'mcp-manus';
export const SERVER_VERSION = PACKAGE_VERSION;

export interface ServerDeps {
  getContext: ContextFactory
}

type ProgressReporter = (message: string) => Promise<void>;

function progressReporter(ctx: ServerContext): ProgressReporter {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return asyncNoop;
  let progress = 0;
  return async (message) => {
    progress++;
    await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress, message } });
  };
}

function toolError(error: unknown): string {
  if (error instanceof ManusApiError) {
    if (error.status === 401) return `${describeError(error)} The configured API key was rejected; run \`mcp-manus doctor\`.`;
    if (error.status === 404) return `${describeError(error)} The task no longer exists in Manus.`;
    if (error.status === 429) return `${describeError(error)} Manus is rate limiting this account; wait a minute before retrying, and keep fewer tasks in flight.`;
    if (error.status >= 500) return `${describeError(error)} Manus returned a server error; retry in a few minutes. Running tasks are unaffected.`;
  }
  return describeError(error);
}

const waitSeconds = (bridge: BridgeContext, requested: number | undefined) => requested ?? bridge.config.defaults.wait_seconds;

/** One run-log line per tool call (design D12): never the prompt, never a key. */
function logCall(bridge: BridgeContext | undefined, tool: string, startedAt: number, outcome: string): void {
  bridge?.log?.info(`${tool} ${outcome} in ${Date.now() - startedAt} ms`);
}

/**
 * 2026-07-28 requests carry the client identity in the lifted `_meta` envelope; the SDK types the
 * envelope as an empty object, so the key is read defensively. 2025-era connections only have the
 * initialize-scoped value.
 */
function clientInfoOf(ctx: ServerContext, server: McpServer): McpClientInfo | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const fromEnvelope = envelope?.['io.modelcontextprotocol/clientInfo'] ?? envelope?.clientInfo;
  if (fromEnvelope && typeof fromEnvelope === 'object' && typeof (fromEnvelope as McpClientInfo).name === 'string') {
    return fromEnvelope;
  }
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- legacy-era fallback, see above
  return server.server.getClientVersion();
}

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: `${INSTRUCTIONS} This server is mcp-manus ${SERVER_VERSION}.` });

  const bridgeContext = (ctx: ServerContext): Promise<BridgeContext> => deps.getContext(clientInfoOf(ctx, server));

  const run = async <T extends Record<string, unknown>>(tool: string, ctx: ServerContext, fn: (bridge: BridgeContext, controls: Omit<WaitControls, 'waitSeconds'>) => Promise<T>): Promise<CallToolResult> => {
    const startedAt = Date.now();
    let bridge: BridgeContext | undefined;
    try {
      bridge = await bridgeContext(ctx);
      const value = await fn(bridge, { signal: ctx.mcpReq.signal, onProgress: progressReporter(ctx) });
      logCall(bridge, tool, startedAt, `ok${typeof value.status === 'string' ? ` ${value.status}` : ''}${typeof value.task_id === 'string' ? ` ${value.task_id}` : ''}`);
      return toolResultOf(value);
    } catch (error) {
      const text = toolError(error);
      bridge?.log?.error(`${tool} failed: ${text}`);
      return { content: [{ type: 'text', text }], isError: true };
    }
  };

  /** The async path (design D3): open the turn, answer with a task handle, and let the client poll `tasks/get`. */
  const runTask = async (tool: string, ctx: ServerContext, start: (bridge: BridgeContext) => Promise<StartedTurn>): Promise<CallToolResult> => {
    const startedAt = Date.now();
    let bridge: BridgeContext | undefined;
    try {
      bridge = await bridgeContext(ctx);
      const started = await start(bridge);
      logCall(bridge, tool, startedAt, `${started.settled ? 'settled' : 'task handle'} ${started.loaded.record.task_id ?? ''}`);
      return started.settled ? toolResultOf(await digestTask(started.settled)) : taskHandle(started.loaded.record);
    } catch (error) {
      const text = toolError(error);
      bridge?.log?.error(`${tool} failed: ${text}`);
      return { content: [{ type: 'text', text }], isError: true };
    }
  };

  server.registerTool('manus_delegate', {
    title: 'Delegate a task to Manus',
    description: 'Run a task on Manus, a separate agent harness with its own model, MCP connectors, Computer Use and cloud sandbox, and wait for the result. Use it for work that needs this Mac\'s desktop apps or logins (target=local), long research, document or site generation, or Manus connectors; not for small edits or quick lookups. Write a self-contained prompt: Manus does not see this conversation. Returns a digest: status, a short summary, the pending question, counts of the structured result, changed files and artifacts, and result_path, a JSON file with the complete result. If the wait runs out, the task keeps running: continue with manus_wait or manus_get. On a client with MCP tasks (Claude Code CLI) it returns a task handle instead, wait_seconds is ignored, and the same result arrives when the task settles. manus_help topic=overview is the full guide.',
    inputSchema: delegateInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  }, (input, ctx) => (clientWantsTask(ctx)
    ? runTask('manus_delegate', ctx, (bridge) => startDelegation(bridge, input))
    : run('manus_delegate', ctx, async (bridge, controls) => digestTask(await createDelegation(bridge, input, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) })))));

  server.registerTool('manus_wait', {
    title: 'Wait for Manus tasks',
    description: 'Wait for one or more running Manus tasks (started with wait_seconds=0, or still running after manus_delegate returned). mode=any returns as soon as one task needs attention. Returns one digest per task in the given order; settled lists the task_ids that are no longer running. This call blocks the session; to keep working meanwhile, invoke `mcp-manus` CLI with `mcp-manus wait <task_id>` in a background shell instead and read its output when it exits.',
    inputSchema: waitInputSchema,
    outputSchema: taskDigestListSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, (input, ctx) => run('manus_wait', ctx, async (bridge, controls) => digestTasks(
    await waitForTasks(bridge, input.task_ids, input.mode, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) })
  )));

  server.registerTool('manus_get', {
    title: 'Get a Manus task',
    description: 'Current status of a Manus task without waiting, as the digest manus_delegate returns. detail=summary returns the whole result object inline, detail=full also the complete final message. Also refreshes the local record under task_dir.',
    inputSchema: getInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, (input, ctx) => run('manus_get', ctx, async (bridge) => (input.detail === 'digest'
    ? digestTask(await getTask(bridge, input.task_id, 'summary'))
    : getTask(bridge, input.task_id, input.detail))));

  server.registerTool('manus_reply', {
    title: 'Reply to Manus',
    description: 'Answer a pending question (status needs_input) or send a follow-up instruction to the same Manus task, then wait like manus_delegate. Most questions go to the human first, with the options and your recommendation; answer yourself only when the brief, the conversation or the repository already settles it, and tell the human what you answered. pending.requires_human=true always goes to the human. On a client with MCP tasks (Claude Code CLI) it returns a task handle instead, wait_seconds is ignored, and the same result arrives when the task settles.',
    inputSchema: replyInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  }, (input, ctx) => (clientWantsTask(ctx)
    ? runTask('manus_reply', ctx, (bridge) => startReply(bridge, input))
    : run('manus_reply', ctx, async (bridge, controls) => digestTask(await replyToTask(bridge, input, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) })))));

  server.registerTool('manus_confirm', {
    title: 'Confirm a Manus action',
    description: 'Approve or reject an action Manus is waiting on (status needs_confirmation), such as sending an email or running a command. Always show the pending action to the human first. Then waits like manus_delegate. On a client with MCP tasks (Claude Code CLI) it returns a task handle instead, wait_seconds is ignored, and the same result arrives when the task settles.',
    inputSchema: confirmInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  }, (input, ctx) => (clientWantsTask(ctx)
    ? runTask('manus_confirm', ctx, (bridge) => startConfirm(bridge, input))
    : run('manus_confirm', ctx, async (bridge, controls) => digestTask(await confirmTask(bridge, input, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) })))));

  server.registerTool('manus_stop', {
    title: 'Stop a Manus task',
    description: 'Stop a running Manus task. The task can be continued later with manus_reply.',
    inputSchema: stopInputSchema,
    outputSchema: bridgeResultSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, (input, ctx) => run('manus_stop', ctx, (bridge) => stopTask(bridge, input.task_id)));

  server.registerTool('manus_delete', {
    title: 'Delete a Manus task',
    description: 'Remove a finished task from Manus so the task list stays clean, once its result has been read and recorded. The local record under task_dir stays. Irreversible in Manus; a task that is already gone counts as deleted.',
    inputSchema: deleteInputSchema,
    outputSchema: z.object({ task_id: z.string(), deleted: z.boolean(), already_gone: z.boolean(), task_dir: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  }, (input, ctx) => run('manus_delete', ctx, async (bridge) => literal(await deleteTask(bridge, input.task_id))));

  server.registerTool('manus_download', {
    title: 'Download Manus artifacts',
    description: 'Download the files a finished Manus task produced to this Mac. Sandbox tasks already get up to the configured budget downloaded into task_dir/outputs; use this for the rest, for another folder, or after a link expired. Returns the usual result with artifacts[].local_path filled in.',
    inputSchema: downloadInputSchema,
    outputSchema: bridgeResultSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, (input, ctx) => run('manus_download', ctx, (bridge) => downloadTask(bridge, input)));

  server.registerTool('manus_help', {
    title: 'Manus guide and catalog',
    description: 'overview, delegation and questions return the usage guide, the same text as the manus-delegate skill: when to delegate, targets, profiles, how to write a brief, who answers a question from Manus, how to read results. catalog returns what manus_delegate can use right now: connector IDs, skill IDs, agent profiles and efforts, the configured defaults, whether target=local is available, and the mcp-manus version.',
    inputSchema: helpInputSchema,
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, (input, ctx) => {
    if (input.topic !== 'catalog') {
      try {
        return { content: [{ type: 'text', text: helpText(input.topic) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: describeError(error) }], isError: true };
      }
    }
    return run('manus_help', ctx, async (bridge) => {
      const result = await catalog(bridge);
      return { ...result, agent_profiles: [...result.agent_profiles], efforts: [...result.efforts] };
    });
  });

  registerTaskHandlers(server, bridgeContext);
  return server;
}

export { BridgeError };
