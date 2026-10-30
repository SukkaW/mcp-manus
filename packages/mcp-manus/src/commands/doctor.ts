/* eslint-disable no-console -- CLI output */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { appendArrayInPlace } from 'foxts/append-array-in-place';
import { ManusClient } from 'manus-api';
import { listWorktrees } from '../bridge/worktree';
import { ConfigError, LAYOUT_VERSION, loadConfig, resolveDeviceId } from '../config/config';
import type { BridgeConfig } from '../config/config';
import { readDesktopDeviceId } from '../config/device';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { createCredentialProvider } from '../credentials';
import type { CredentialProvider } from '../credentials';
import { defaultExecFile } from '../credentials/exec';
import type { ExecFile } from '../credentials/exec';
import { findOp, listOpAccounts, matchesOpAccount, opVersion } from '../credentials/onepassword';
import { describeError } from '../errors';
import { packageVersion } from '../guidance';
import { directorySize, formatBytes } from '../records/size';
import { listTasks, readIndex } from '../records/task-record';
import type { ListedTask } from '../records/task-record';

type Level = 'ok' | 'warn' | 'fail' | 'skip';

export interface Check {
  name: string,
  level: Level,
  detail: string
}

async function checkRoot(paths: BridgePaths): Promise<Check> {
  try {
    const mode = (await stat(paths.root)).mode & 0o777;
    return mode === 0o700
      ? { name: 'Root directory', level: 'ok', detail: `${paths.root} (mode 700)` }
      : { name: 'Root directory', level: 'warn', detail: `${paths.root} has mode ${mode.toString(8)}, expected 700` };
  } catch {
    return { name: 'Root directory', level: 'fail', detail: `${paths.root} does not exist. Run \`mcp-manus setup\`.` };
  }
}

async function checkOnePassword(config: BridgeConfig, env: NodeJS.ProcessEnv): Promise<Check[]> {
  const { onepassword } = config.credentials;
  const opPath = await findOp(onepassword.op_path, env);
  if (!opPath) {
    return [{ name: '1Password CLI', level: 'fail', detail: 'op not found. Install it, or set credentials.onepassword.op_path.' }];
  }

  const checks: Check[] = [];
  try {
    const [version, accounts] = await Promise.all([opVersion(opPath), listOpAccounts(opPath)]);
    checks.push({ name: '1Password CLI', level: 'ok', detail: `op ${version} at ${opPath}` });
    const configured = onepassword.account;
    if (configured) {
      checks.push(accounts.some((candidate) => matchesOpAccount(configured, candidate))
        ? { name: '1Password account', level: 'ok', detail: configured }
        : { name: '1Password account', level: 'fail', detail: `${configured} is not in \`op account list\`` });
    } else if (accounts.length > 1) {
      checks.push({ name: '1Password account', level: 'warn', detail: `${accounts.length} accounts signed in and none configured; op uses the most recently signed-in one. Run \`mcp-manus setup\`.` });
    } else {
      checks.push({ name: '1Password account', level: 'ok', detail: 'single account' });
    }
  } catch (error) {
    checks.push({ name: '1Password CLI', level: 'fail', detail: `${opPath}: ${describeError(error)}` });
  }
  checks.push(onepassword.reference
    ? { name: '1Password reference', level: 'ok', detail: onepassword.reference }
    : { name: '1Password reference', level: 'fail', detail: 'not set. Run `mcp-manus setup`.' });
  return checks;
}

async function checkApiKey(provider: CredentialProvider): Promise<{ check: Check, ok: boolean }> {
  const started = Date.now();
  try {
    await provider.getApiKey();
    return { check: { name: 'API key', level: 'ok', detail: `read from ${provider.source} in ${Date.now() - started} ms` }, ok: true };
  } catch (error) {
    return { check: { name: 'API key', level: 'fail', detail: describeError(error) }, ok: false };
  }
}

async function checkDevice(config: BridgeConfig, env: NodeJS.ProcessEnv): Promise<Check> {
  const deviceId = resolveDeviceId(config, env);
  if (!deviceId) {
    return { name: 'Device ID', level: 'warn', detail: 'not set; local tasks are unavailable until `mcp-manus setup` records one' };
  }
  const override = env.MANUS_DEVICE_ID ? ' (from MANUS_DEVICE_ID)' : '';
  let desktop: string | undefined;
  try {
    desktop = await readDesktopDeviceId();
  } catch (error) {
    return { name: 'Device ID', level: 'warn', detail: `${deviceId}${override}; Manus Desktop storage unreadable: ${describeError(error)}` };
  }
  if (desktop === undefined) {
    return { name: 'Device ID', level: 'warn', detail: `${deviceId}${override}; Manus Desktop storage not found on this Mac` };
  }
  return desktop === deviceId
    ? { name: 'Device ID', level: 'ok', detail: `${deviceId}${override}, matches Manus Desktop` }
    : { name: 'Device ID', level: 'warn', detail: `${deviceId}${override} differs from Manus Desktop (${desktop})` };
}

function print(checks: Check[]): void {
  const width = Math.max(...checks.map((check) => check.name.length));
  for (let i = 0, len = checks.length; i < len; i++) {
    const check = checks[i];
    console.log(`${check.level.toUpperCase().padEnd(4)}  ${check.name.padEnd(width)}  ${check.detail}`);
  }
}

/** `layout.json` must match the code (design D14.1); a newer layout means a newer mcp-manus wrote here. */
export async function checkLayout(paths: BridgePaths): Promise<Check> {
  try {
    const { layout_version } = JSON.parse(await readFile(paths.layoutFile, 'utf8')) as { layout_version?: number };
    return layout_version === LAYOUT_VERSION
      ? { name: 'Layout', level: 'ok', detail: `version ${layout_version}` }
      : { name: 'Layout', level: 'fail', detail: `${paths.layoutFile} says version ${layout_version}, this mcp-manus writes version ${LAYOUT_VERSION}` };
  } catch (error) {
    return { name: 'Layout', level: 'warn', detail: `${paths.layoutFile} unreadable: ${describeError(error)}` };
  }
}

/** Index entries pointing nowhere are harmless (lookups fall back to a scan); tasks missing from the index slow lookups down. */
export async function checkIndex(paths: BridgePaths, tasks: readonly ListedTask[]): Promise<Check> {
  const entries = await readIndex(paths);
  const dirs = new Set(tasks.map((task) => path.relative(paths.root, task.dir)));
  const indexed = new Set(entries.map((entry) => entry.dir));
  const dangling = entries.filter((entry) => !dirs.has(entry.dir)).length;
  const missing = tasks.filter((task) => task.record.task_id !== null && !indexed.has(path.relative(paths.root, task.dir))).length;
  if (dangling === 0 && missing === 0) return { name: 'Index', level: 'ok', detail: `${entries.length} entries, ${tasks.length} task directories` };
  return { name: 'Index', level: 'warn', detail: `${dangling} entries point at deleted directories, ${missing} task directories are not indexed (lookups fall back to scanning)` };
}

/** Worktrees whose directory went away (Finder delete) leave stale entries behind in the source repository (design D14.9). */
export async function checkWorktrees(tasks: readonly ListedTask[], execFile: ExecFile = defaultExecFile): Promise<Check> {
  const repos = new Set<string>();
  for (let i = 0, len = tasks.length; i < len; i++) {
    const { worktree } = tasks[i].record;
    if (worktree) repos.add(worktree.repo);
  }
  if (repos.size === 0) return { name: 'Worktrees', level: 'ok', detail: 'none recorded' };
  const stale: string[] = [];
  for (const repo of repos) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one git call per repository
      const entries = await listWorktrees(repo, execFile);
      if (entries.some((entry) => entry.prunable)) stale.push(repo);
    } catch (error) {
      stale.push(`${repo} (${describeError(error)})`);
    }
  }
  return stale.length === 0
    ? { name: 'Worktrees', level: 'ok', detail: `${repos.size} repositories, no stale entries` }
    : { name: 'Worktrees', level: 'warn', detail: `stale worktree entries; run \`git worktree prune\` in: ${stale.join(', ')}` };
}

const SIZE_WARN_BYTES = 5 * 1024 * 1024 * 1024;

/** Every `defaults.attachments` entry must be an existing file, or every delegation would fail (design D5). */
export async function checkDefaultAttachments(config: BridgeConfig): Promise<Check> {
  const { attachments } = config.defaults;
  if (attachments.length === 0) return { name: 'Default attachments', level: 'ok', detail: 'none configured' };
  const missing: string[] = [];
  for (let i = 0, len = attachments.length; i < len; i++) {
    try {
      // eslint-disable-next-line no-await-in-loop -- a handful of files
      if (!(await stat(attachments[i])).isFile()) missing.push(attachments[i]);
    } catch {
      missing.push(attachments[i]);
    }
  }
  return missing.length === 0
    ? { name: 'Default attachments', level: 'ok', detail: attachments.join(', ') }
    : { name: 'Default attachments', level: 'fail', detail: `not a readable file, every manus_delegate would fail: ${missing.join(', ')}` };
}

export async function checkSize(paths: BridgePaths): Promise<Check> {
  const bytes = await directorySize(paths.root);
  return bytes > SIZE_WARN_BYTES
    ? { name: 'Size', level: 'warn', detail: `${formatBytes(bytes)} under ${paths.root}; run \`mcp-manus clean --older-than 30d\`` }
    : { name: 'Size', level: 'ok', detail: formatBytes(bytes) };
}

const MANUS_IGNORE_SAMPLE = 50;
const TRAILING_SLASH = /\/$/;

/** Manus writes `.manus/` into the working directory (P0 T5); repositories handed to it should ignore that folder. */
export async function checkManusIgnore(tasks: readonly ListedTask[]): Promise<Check> {
  const repos = new Set<string>();
  const unignored: string[] = [];
  for (let i = 0, len = tasks.length; i < len && repos.size < MANUS_IGNORE_SAMPLE; i++) {
    const { record } = tasks[i];
    const dir = record.worktree?.repo ?? record.working_directory;
    if (!dir || repos.has(dir)) continue;
    repos.add(dir);
    try {
      // eslint-disable-next-line no-await-in-loop -- a few stats per repository
      await stat(path.join(dir, '.git'));
      // eslint-disable-next-line no-await-in-loop -- see above
      const ignore = await readFile(path.join(dir, '.gitignore'), 'utf8').catch(() => '');
      if (!ignore.split('\n').some((line) => line.trim().replace(TRAILING_SLASH, '') === '.manus')) unignored.push(dir);
    } catch {
      // not a repository, or gone
    }
  }
  return unignored.length === 0
    ? { name: '.manus ignore', level: 'ok', detail: repos.size === 0 ? 'no caller directories recorded' : `${repos.size} directories checked` }
    : { name: '.manus ignore', level: 'warn', detail: `add \`.manus/\` to .gitignore in: ${unignored.join(', ')}` };
}

export async function runDoctor(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  console.log(`mcp-manus ${packageVersion()}\n`);
  const paths = resolvePaths(env);
  const checks: Check[] = [await checkRoot(paths)];

  let config: BridgeConfig | undefined;
  try {
    config = await loadConfig(paths);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    checks.push({ name: 'Config', level: 'fail', detail: error.message });
  }
  if (!config) {
    if (checks.length === 1) checks.push({ name: 'Config', level: 'fail', detail: `${paths.configFile} not found. Run \`mcp-manus setup\`.` });
    print(checks);
    return 1;
  }
  checks.push({ name: 'Config', level: 'ok', detail: `${paths.configFile} (version ${config.version})` }, await checkLayout(paths));

  const provider = createCredentialProvider(config.credentials, { env });
  if (provider.source === 'env') {
    checks.push({ name: 'Credential source', level: 'warn', detail: `MANUS_API_KEY is set and overrides the configured source (${config.credentials.source})` });
  } else {
    checks.push({ name: 'Credential source', level: 'ok', detail: config.credentials.source === 'keychain'
      ? `Keychain (service "${config.credentials.keychain.service}", account "${config.credentials.keychain.account}")`
      : '1Password (CLI)' });
    if (config.credentials.source === '1password') appendArrayInPlace(checks, await checkOnePassword(config, env));
  }

  const apiKey = await checkApiKey(provider);
  checks.push(apiKey.check);

  let apiOk = false;
  const client = new ManusClient({ getApiKey: () => provider.getApiKey(), onUnauthorized: () => provider.invalidate() });
  if (apiKey.ok) {
    try {
      const me = await client.userMe();
      apiOk = true;
      checks.push({ name: 'Manus API', level: 'ok', detail: `user.me: ${me.name ? `${me.name} (${me.user_id})` : me.user_id}` });
    } catch (error) {
      checks.push({ name: 'Manus API', level: 'fail', detail: describeError(error) });
    }
  } else {
    checks.push({ name: 'Manus API', level: 'skip', detail: 'no key' });
  }

  checks.push(await checkDevice(config, env));

  const projectId = config.project_id;
  if (!projectId) {
    checks.push({ name: 'Project', level: 'warn', detail: 'not set' });
  } else if (apiOk) {
    try {
      const { data } = await client.projectList();
      const project = data.find((candidate) => candidate.id === projectId);
      checks.push(project
        ? { name: 'Project', level: 'ok', detail: `${project.name ?? ''} (${project.id})` }
        : { name: 'Project', level: 'fail', detail: `${projectId} is not in project.list` });
    } catch (error) {
      checks.push({ name: 'Project', level: 'fail', detail: describeError(error) });
    }
  } else {
    checks.push({ name: 'Project', level: 'skip', detail: projectId });
  }

  checks.push({ name: 'Local control grant', level: 'skip', detail: 'verified by the first local task; HTTP 403 permission_denied means the API key has no remote-control grant in Manus Desktop' });

  const tasks = await listTasks(paths);
  appendArrayInPlace(checks, [await checkDefaultAttachments(config), await checkIndex(paths, tasks), await checkWorktrees(tasks), await checkManusIgnore(tasks), await checkSize(paths)]);

  print(checks);
  return checks.some((check) => check.level === 'fail') ? 1 : 0;
}
