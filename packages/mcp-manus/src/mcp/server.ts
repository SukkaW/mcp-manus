import { asyncNoop } from 'foxts/noop';
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import { ManusApiError } from 'manus-api';
import { z } from 'zod';
import { BridgeError, catalog, confirmTask, createDelegation, downloadTask, getTask, replyToTask, startConfirm, startDelegation, startReply, stopTask, waitForTasks } from '../bridge/delegate';
import type { BridgeContext, StartedTurn, WaitControls } from '../bridge/delegate';
import { confirmInputSchema, delegateInputSchema, downloadInputSchema, getInputSchema, helpInputSchema, replyInputSchema, stopInputSchema, waitInputSchema } from '../bridge/params';
import { bridgeResultListSchema, bridgeResultSchema } from '../bridge/result';
import { describeError } from '../errors';
import type { ContextFactory, McpClientInfo } from './context';
import { clientWantsTask, registerTaskHandlers, taskHandle, toolResultOf } from './tasks';

export const SERVER_NAME = 'mcp-manus';
export const SERVER_VERSION = '0.0.0';

/** Loaded by Claude Code at session start (design D13 L1, at most 4,096 characters). Final wording comes with the skill in P5. */
const INSTRUCTIONS = 'mcp-manus hands whole tasks to Manus, which runs them on this Mac or in its cloud sandbox and reports back like a subagent. Call manus_help with topic=catalog to see the available connectors, skills, profiles and defaults before the first manus_delegate.';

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
  }
  return describeError(error);
}

const waitSeconds = (bridge: BridgeContext, requested: number | undefined) => requested ?? bridge.config.defaults.wait_seconds;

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
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  const bridgeContext = (ctx: ServerContext): Promise<BridgeContext> => deps.getContext(clientInfoOf(ctx, server));

  const run = async <T extends Record<string, unknown>>(ctx: ServerContext, fn: (bridge: BridgeContext, controls: Omit<WaitControls, 'waitSeconds'>) => Promise<T>): Promise<CallToolResult> => {
    try {
      const bridge = await bridgeContext(ctx);
      const value = await fn(bridge, { signal: ctx.mcpReq.signal, onProgress: progressReporter(ctx) });
      return toolResultOf(value);
    } catch (error) {
      return { content: [{ type: 'text', text: toolError(error) }], isError: true };
    }
  };

  /** The async path (design D3): open the turn, answer with a task handle, and let the client poll `tasks/get`. */
  const runTask = async (ctx: ServerContext, start: (bridge: BridgeContext) => Promise<StartedTurn>): Promise<CallToolResult> => {
    try {
      const started = await start(await bridgeContext(ctx));
      return started.settled ? toolResultOf(started.settled) : taskHandle(started.loaded.record);
    } catch (error) {
      return { content: [{ type: 'text', text: toolError(error) }], isError: true };
    }
  };

  server.registerTool('manus_delegate', {
    title: 'Delegate a task to Manus',
    description: 'Start a Manus task and wait for the result, like handing work to a subagent. Use it for work that needs this Mac\'s desktop apps or logins (target=local), long research, document or site generation, or Manus connectors; not for small edits or quick lookups. Write a self-contained prompt. Returns status, summary, result (when output_schema was given), changed_files, artifacts, pending question and the next step. If the wait runs out, the task keeps running: continue with manus_wait or manus_get. On a client with MCP tasks (Claude Code CLI) it returns a task handle instead, wait_seconds is ignored, and the same result arrives when the task settles.',
    inputSchema: delegateInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  }, (input, ctx) => (clientWantsTask(ctx)
    ? runTask(ctx, (bridge) => startDelegation(bridge, input))
    : run(ctx, (bridge, controls) => createDelegation(bridge, input, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) }))));

  server.registerTool('manus_wait', {
    title: 'Wait for Manus tasks',
    description: 'Wait for one or more running Manus tasks (started with wait_seconds=0, or still running after manus_delegate returned). mode=any returns as soon as one task needs attention. Returns one result per task in the given order.',
    inputSchema: waitInputSchema,
    outputSchema: bridgeResultListSchema,
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, (input, ctx) => run(ctx, async (bridge, controls) => ({
    results: await waitForTasks(bridge, input.task_ids, input.mode, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) })
  })));

  server.registerTool('manus_get', {
    title: 'Get a Manus task',
    description: 'Current status and result of a Manus task without waiting. detail=full adds the complete final message. Also refreshes the local record under task_dir.',
    inputSchema: getInputSchema,
    outputSchema: bridgeResultSchema,
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, (input, ctx) => run(ctx, (bridge) => getTask(bridge, input.task_id, input.detail)));

  server.registerTool('manus_reply', {
    title: 'Reply to Manus',
    description: 'Answer a pending question (status needs_input) or send a follow-up instruction to the same Manus task, then wait like manus_delegate. Relay questions with requires_human=true to the human before answering. On a client with MCP tasks (Claude Code CLI) it returns a task handle instead, wait_seconds is ignored, and the same result arrives when the task settles.',
    inputSchema: replyInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  }, (input, ctx) => (clientWantsTask(ctx)
    ? runTask(ctx, (bridge) => startReply(bridge, input))
    : run(ctx, (bridge, controls) => replyToTask(bridge, input, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) }))));

  server.registerTool('manus_confirm', {
    title: 'Confirm a Manus action',
    description: 'Approve or reject an action Manus is waiting on (status needs_confirmation), such as sending an email or running a command. Always show the pending action to the human first. Then waits like manus_delegate. On a client with MCP tasks (Claude Code CLI) it returns a task handle instead, wait_seconds is ignored, and the same result arrives when the task settles.',
    inputSchema: confirmInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  }, (input, ctx) => (clientWantsTask(ctx)
    ? runTask(ctx, (bridge) => startConfirm(bridge, input))
    : run(ctx, (bridge, controls) => confirmTask(bridge, input, { ...controls, waitSeconds: waitSeconds(bridge, input.wait_seconds) }))));

  server.registerTool('manus_stop', {
    title: 'Stop a Manus task',
    description: 'Stop a running Manus task. The task can be continued later with manus_reply.',
    inputSchema: stopInputSchema,
    outputSchema: bridgeResultSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, (input, ctx) => run(ctx, (bridge) => stopTask(bridge, input.task_id)));

  server.registerTool('manus_download', {
    title: 'Download Manus artifacts',
    description: 'Download the files a finished Manus task produced to this Mac. Sandbox tasks already get up to the configured budget downloaded into task_dir/outputs; use this for the rest, for another folder, or after a link expired. Returns the usual result with artifacts[].local_path filled in.',
    inputSchema: downloadInputSchema,
    outputSchema: bridgeResultSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, (input, ctx) => run(ctx, (bridge) => downloadTask(bridge, input)));

  server.registerTool('manus_help', {
    title: 'Manus catalog',
    description: 'What manus_delegate can use: connector IDs, skill IDs, agent profiles and efforts, the configured defaults, and whether target=local is available.',
    inputSchema: helpInputSchema,
    outputSchema: z.object({
      connectors: z.array(z.object({ id: z.string(), name: z.string().nullable(), type: z.string().nullable(), category: z.string().nullable(), description: z.string().nullable() })),
      skills: z.array(z.object({ id: z.string(), name: z.string().nullable(), owner_type: z.string().nullable(), description: z.string().nullable() })),
      agent_profiles: z.array(z.string()),
      efforts: z.array(z.string()),
      defaults: z.record(z.string(), z.unknown()),
      local_target_available: z.boolean()
    }),
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, (_input, ctx) => run(ctx, async (bridge) => {
    const result = await catalog(bridge);
    return { ...result, agent_profiles: [...result.agent_profiles], efforts: [...result.efforts] };
  }));

  registerTaskHandlers(server, bridgeContext);
  return server;
}

export { BridgeError };
