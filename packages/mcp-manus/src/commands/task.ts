/* eslint-disable no-console -- CLI output */
import process from 'node:process';
import { parseArgs } from 'node:util';
import { AGENT_EFFORTS, AGENT_PROFILES } from 'manus-api';
import type { AgentEffort, AgentProfile } from 'manus-api';
import { createDelegation, getTask, replyToTask } from '../bridge/delegate';
import type { BridgeResult } from '../bridge/result';
import { createContextFactory } from '../mcp/context';

/** The debug commands print the same result object the tools return and exit 1 when the task failed (design D1). */
function report(result: BridgeResult): number {
  console.log(JSON.stringify(result, null, 2));
  return result.status === 'failed' ? 1 : 0;
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`--${name} must be one of ${allowed.join(', ')}, got "${value}".`);
}

function seconds(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`--${name} must be a whole number of seconds, got "${value}".`);
  return parsed;
}

const context = (env: NodeJS.ProcessEnv) => createContextFactory(env)({ name: 'mcp-manus' });

/** `mcp-manus run --prompt … [--title] [--target] [--dir] [--isolation] [--profile] [--effort] [--attach …] [--wait N]` */
export async function runRun(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      prompt: { type: 'string' },
      title: { type: 'string' },
      target: { type: 'string' },
      dir: { type: 'string' },
      isolation: { type: 'string' },
      profile: { type: 'string' },
      effort: { type: 'string' },
      attach: { type: 'string', multiple: true },
      wait: { type: 'string' }
    }
  });
  if (!values.prompt) {
    console.error('Usage: mcp-manus run --prompt <text> [--title <t>] [--target local|sandbox] [--dir <abs path>] [--isolation shared|worktree] [--profile lite|standard|max] [--effort medium|high|extra|ultra] [--attach <abs path>]... [--wait <seconds>]');
    return 1;
  }
  const ctx = await context(env);
  const waitSeconds = seconds('wait', values.wait) ?? ctx.config.defaults.wait_seconds;
  return report(await createDelegation(ctx, {
    prompt: values.prompt,
    title: values.title,
    target: oneOf('target', values.target, ['local', 'sandbox']),
    working_directory: values.dir,
    isolation: oneOf('isolation', values.isolation, ['shared', 'worktree']),
    agent_profile: oneOf<AgentProfile>('profile', values.profile, AGENT_PROFILES),
    effort: oneOf<AgentEffort>('effort', values.effort, AGENT_EFFORTS),
    attachments: values.attach
  }, { waitSeconds }));
}

/** `mcp-manus get <task_id> [--full]` */
export async function runGet(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { full: { type: 'boolean' } } });
  if (positionals.length !== 1) {
    console.error('Usage: mcp-manus get <task_id> [--full]');
    return 1;
  }
  return report(await getTask(await context(env), positionals[0], values.full ? 'full' : 'summary'));
}

/** `mcp-manus reply <task_id> <message> [--wait N]` */
export async function runReply(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { wait: { type: 'string' } } });
  if (positionals.length !== 2) {
    console.error('Usage: mcp-manus reply <task_id> <message> [--wait <seconds>]');
    return 1;
  }
  const ctx = await context(env);
  const waitSeconds = seconds('wait', values.wait) ?? ctx.config.defaults.wait_seconds;
  return report(await replyToTask(ctx, { task_id: positionals[0], message: positionals[1] }, { waitSeconds }));
}
