import { mkdir, readFile } from 'node:fs/promises';
import process from 'node:process';
import { writeFile } from 'atomically';
import { AGENT_EFFORTS, AGENT_PROFILES } from 'manus-api';
import { z } from 'zod';
import type { BridgePaths } from './paths';

export const LAYOUT_VERSION = 1;
/** Leaves a sync about a minute under the Codex `tool_timeout_sec` that install writes (CODEX_TOOL_TIMEOUT_SEC). */
export const MAX_WAIT_SECONDS = 840;

/** `~/Manus MCP/.bridge/config.json` (design 6.3). The API key itself never lives here (D15). */
export const configSchema = z.object({
  version: z.literal(1),
  device_id: z.string().min(1).nullable().default(null),
  project_id: z.string().min(1).nullable().default(null),
  credentials: z.object({
    source: z.enum(['keychain', '1password']).default('keychain'),
    keychain: z.object({
      service: z.string().min(1).default('mcp-manus'),
      account: z.string().min(1).default('default')
    }).prefault({}),
    onepassword: z.object({
      /** `op://<vault>/<item>/<field>`; a reference, not a secret. */
      reference: z.string().min(1).nullable().default(null),
      /** Sign-in address, account ID or user ID, passed to `op --account` as is. */
      account: z.string().min(1).nullable().default(null),
      method: z.literal('cli').default('cli'),
      op_path: z.string().min(1).nullable().default(null)
    }).prefault({})
  }).prefault({}),
  defaults: z.object({
    target: z.enum(['local', 'sandbox']).default('local'),
    agent_profile: z.enum(AGENT_PROFILES).default('standard'),
    effort: z.enum(AGENT_EFFORTS).nullable().default(null),
    interactive_mode: z.boolean().default(true),
    isolation: z.enum(['shared', 'worktree']).default('shared'),
    /** Larger values are cut to the cap rather than rejected, which would fail every call. */
    wait_seconds: z.number().int().min(0).transform((value) => Math.min(value, MAX_WAIT_SECONDS)).default(600),
    locale: z.string().min(1).nullable().default(null),
    share_visibility: z.enum(['private', 'team', 'public']).default('private'),
    /** Absolute paths attached to every `manus_delegate`, such as a rules file (design D5). */
    attachments: z.array(z.string().min(1)).default([])
  }).prefault({}),
  limits: z.object({
    max_return_chars: z.number().int().positive().default(10000),
    auto_download_max_mb: z.number().positive().default(100),
    poll_budget_per_min: z.number().int().positive().default(60)
  }).prefault({})
});

export type BridgeConfig = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export function defaultConfig(): BridgeConfig {
  return configSchema.parse({ version: LAYOUT_VERSION });
}

/** Returns `undefined` when no config file exists yet. */
export async function loadConfig(paths: BridgePaths): Promise<BridgeConfig | undefined> {
  let text: string;
  try {
    text = await readFile(paths.configFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${paths.configFile} is not valid JSON: ${(error as Error).message}`);
  }

  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(`${paths.configFile} is invalid:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** Atomic write (temp file plus rename), so concurrent readers never see a partial file (D14.7). */
export async function saveConfig(paths: BridgePaths, config: BridgeConfig): Promise<void> {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  await mkdir(paths.bridgeDir, { recursive: true, mode: 0o700 });
  await writeFile(paths.configFile, `${JSON.stringify(configSchema.parse(config), null, 2)}\n`, { mode: 0o600 });

  try {
    await readFile(paths.layoutFile);
  } catch {
    await writeFile(paths.layoutFile, `${JSON.stringify({ layout_version: LAYOUT_VERSION })}\n`, { mode: 0o600 });
  }
}

/** `MANUS_DEVICE_ID` overrides the configured device (design 6.3). */
export function resolveDeviceId(config: BridgeConfig, env: NodeJS.ProcessEnv = process.env): string | null {
  return env.MANUS_DEVICE_ID || config.device_id;
}
