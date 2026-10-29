/* eslint-disable no-console -- CLI output */
import { cp, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { writeFile } from 'atomically';
import { resolvePaths } from '../config/paths';
import { defaultExecFile } from '../credentials/exec';
import type { ExecFile, ExecFileError } from '../credentials/exec';
import { PROJECT_SNIPPET, SKILL_NAME, skillDir } from '../guidance';

/** The server's name in the Claude Code and Codex configurations. */
export const MCP_SERVER_KEY = 'manus';
/** Codex kills a tool call after `tool_timeout_sec` (default 60); the sync path waits up to `wait_seconds`. */
export const CODEX_TOOL_TIMEOUT_SEC = 900;
const CLI_TIMEOUT_MS = 60000;
const TOOL_TIMEOUT_LINE = /^\s*tool_timeout_sec\s*=/;

export interface InstallDeps {
  env: NodeJS.ProcessEnv,
  execFile: ExecFile,
  homedir: string,
  /** Absolute path of the built `dist/bin.js`, registered as `node <binPath> mcp`. */
  binPath: string,
  skillSource: string
}

export interface InstallStep {
  name: string,
  level: 'ok' | 'skip' | 'fail',
  detail: string
}

interface CliRun {
  ok: boolean,
  missing: boolean,
  output: string
}

async function runCli(execFile: ExecFile, file: string, args: readonly string[]): Promise<CliRun> {
  try {
    const { stdout, stderr } = await execFile(file, args, { timeout: CLI_TIMEOUT_MS });
    return { ok: true, missing: false, output: `${stdout}${stderr}` };
  } catch (error) {
    const failure = error as ExecFileError;
    const output = `${failure.stdout ?? ''}${failure.stderr ?? ''}` || failure.message;
    return { ok: false, missing: failure.code === 'ENOENT', output };
  }
}

function flagPairs(flag: string, values: readonly string[]): string[] {
  const args: string[] = [];
  for (let i = 0, len = values.length; i < len; i++) args.push(flag, values[i]);
  return args;
}

/** `claude mcp add` refuses an existing name, so an earlier registration is removed first. */
async function registerClaude(deps: InstallDeps, command: readonly string[], envPairs: readonly string[]): Promise<InstallStep> {
  const name = 'Claude Code';
  const add = ['mcp', 'add', '--scope', 'user', MCP_SERVER_KEY, ...flagPairs('-e', envPairs), '--', ...command];
  let result = await runCli(deps.execFile, 'claude', add);
  if (result.missing) return { name, level: 'skip', detail: `claude is not on PATH. Register it yourself: claude ${add.join(' ')}` };
  if (!result.ok && result.output.includes('already exists')) {
    await runCli(deps.execFile, 'claude', ['mcp', 'remove', '-s', 'user', MCP_SERVER_KEY]);
    result = await runCli(deps.execFile, 'claude', add);
  }
  return result.ok
    ? { name, level: 'ok', detail: `"${MCP_SERVER_KEY}" registered in user scope` }
    : { name, level: 'fail', detail: result.output.trim() };
}

type TimeoutOutcome = 'added' | 'present' | 'table-missing';

/**
 * Inserts `tool_timeout_sec` right after the `[mcp_servers.manus]` header (`codex mcp add` writes
 * the key-value lines first and the `env` sub-table after them). An existing value is kept.
 */
export async function ensureCodexTimeout(configFile: string): Promise<TimeoutOutcome> {
  const lines = (await readFile(configFile, 'utf8')).split('\n');
  const header = lines.findIndex((line) => line.trim() === `[mcp_servers.${MCP_SERVER_KEY}]`);
  if (header === -1) return 'table-missing';
  for (let i = header + 1, len = lines.length; i < len && lines[i].trimStart()[0] !== '['; i++) {
    if (TOOL_TIMEOUT_LINE.test(lines[i])) return 'present';
  }
  lines.splice(header + 1, 0, `tool_timeout_sec = ${CODEX_TOOL_TIMEOUT_SEC}`);
  await writeFile(configFile, lines.join('\n'));
  return 'added';
}

/** `codex mcp add` overwrites an existing entry, so no removal is needed. */
async function registerCodex(deps: InstallDeps, command: readonly string[], envPairs: readonly string[]): Promise<InstallStep> {
  const name = 'Codex';
  const add = ['mcp', 'add', MCP_SERVER_KEY, ...flagPairs('--env', envPairs), '--', ...command];
  const result = await runCli(deps.execFile, 'codex', add);
  if (result.missing) return { name, level: 'skip', detail: `codex is not on PATH. Register it yourself: codex ${add.join(' ')}` };
  if (!result.ok) return { name, level: 'fail', detail: result.output.trim() };

  const configFile = path.join(deps.env.CODEX_HOME || path.join(deps.homedir, '.codex'), 'config.toml');
  const timeout = await ensureCodexTimeout(configFile);
  const detail = `"${MCP_SERVER_KEY}" registered in ${configFile}`;
  if (timeout === 'table-missing') {
    return { name, level: 'fail', detail: `${detail}, but no [mcp_servers.${MCP_SERVER_KEY}] table was found there. Add tool_timeout_sec = ${CODEX_TOOL_TIMEOUT_SEC} to it yourself.` };
  }
  return { name, level: 'ok', detail: `${detail}; tool_timeout_sec ${timeout === 'added' ? `= ${CODEX_TOOL_TIMEOUT_SEC} added` : 'already set'}` };
}

/** The same skill directory goes to both hosts (design D13: Claude Code `~/.claude/skills`, Codex `~/.agents/skills`). */
async function copySkill(deps: InstallDeps): Promise<InstallStep> {
  const targets = [path.join(deps.homedir, '.claude', 'skills', SKILL_NAME), path.join(deps.homedir, '.agents', 'skills', SKILL_NAME)];
  for (let i = 0, len = targets.length; i < len; i++) {
    // eslint-disable-next-line no-await-in-loop -- two copies, reported together
    await cp(deps.skillSource, targets[i], { recursive: true, force: true });
  }
  return { name: 'Skill', level: 'ok', detail: `copied to ${targets.join(' and ')}` };
}

export async function install(deps: InstallDeps): Promise<InstallStep[]> {
  // An unset variable means the hosts use the default root anyway (design 6.3).
  const envPairs = deps.env.MANUS_MCP_ROOT ? [`MANUS_MCP_ROOT=${resolvePaths(deps.env).root}`] : [];
  const command = ['node', deps.binPath, 'mcp'];
  return [
    await registerClaude(deps, command, envPairs),
    await registerCodex(deps, command, envPairs),
    await copySkill(deps)
  ];
}

/** `mcp-manus install` (design D1, §4.1): registers the server in both hosts and installs the skill. Re-run after moving or rebuilding this checkout. */
export async function runInstall(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const deps: InstallDeps = {
    env,
    execFile: defaultExecFile,
    homedir: homedir(),
    binPath: await realpath(process.argv[1]),
    skillSource: skillDir()
  };
  const steps = await install(deps);
  const width = Math.max(...steps.map((step) => step.name.length));
  for (let i = 0, len = steps.length; i < len; i++) {
    console.log(`${steps[i].level.toUpperCase().padEnd(4)}  ${steps[i].name.padEnd(width)}  ${steps[i].detail}`);
  }
  console.log(`\nServer command: node ${deps.binPath} mcp`);
  console.log('Restart your Claude Code and Codex sessions to pick this up.');
  console.log(`\nOptional snippet for a project's CLAUDE.md or AGENTS.md (fill in the brackets):\n\n${PROJECT_SNIPPET}`);
  return steps.some((step) => step.level === 'fail') ? 1 : 0;
}
