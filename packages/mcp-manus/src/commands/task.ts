/* eslint-disable no-console -- CLI output */
import process from 'node:process';
import { createDelegation, getTask, replyToTask } from '../bridge/delegate';
import type { DelegateInput } from '../bridge/params';
import type { BridgeResult } from '../bridge/result';
import { createContextFactory } from '../mcp/context';

/** The debug commands print the same result object the tools return and exit 1 when the task failed (design D1). */
function report(result: BridgeResult): number {
  console.log(JSON.stringify(result, null, 2));
  return result.status === 'failed' ? 1 : 0;
}

const context = (env: NodeJS.ProcessEnv) => createContextFactory(env)({ name: 'mcp-manus' });

/** `mcp-manus run --prompt … [--title] [--target] [--dir] [--isolation] [--profile] [--effort] [--attach …] [--wait N]` */
export async function runRun(input: DelegateInput, waitSeconds: number | undefined, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const ctx = await context(env);
  return report(await createDelegation(ctx, input, { waitSeconds: waitSeconds ?? ctx.config.defaults.wait_seconds }));
}

/** `mcp-manus get <task_id> [--full]` */
export async function runGet(taskId: string, full: boolean, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return report(await getTask(await context(env), taskId, full ? 'full' : 'summary'));
}

/** `mcp-manus reply <task_id> <message> [--wait N]` */
export async function runReply(taskId: string, message: string, waitSeconds: number | undefined, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const ctx = await context(env);
  return report(await replyToTask(ctx, { task_id: taskId, message }, { waitSeconds: waitSeconds ?? ctx.config.defaults.wait_seconds }));
}
