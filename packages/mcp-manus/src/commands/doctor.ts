/* eslint-disable no-console -- CLI output */
import { stat } from 'node:fs/promises';
import process from 'node:process';
import { appendArrayInPlace } from 'foxts/append-array-in-place';
import { ManusClient } from 'manus-api';
import { ConfigError, loadConfig, resolveDeviceId } from '../config/config';
import type { BridgeConfig } from '../config/config';
import { readDesktopDeviceId } from '../config/device';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { createCredentialProvider } from '../credentials';
import type { CredentialProvider } from '../credentials';
import { findOp, listOpAccounts, matchesOpAccount, opVersion } from '../credentials/onepassword';
import { describeError } from '../errors';

type Level = 'ok' | 'warn' | 'fail' | 'skip';

interface Check {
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

export async function runDoctor(env: NodeJS.ProcessEnv = process.env): Promise<number> {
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
  checks.push({ name: 'Config', level: 'ok', detail: `${paths.configFile} (version ${config.version})` });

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

  print(checks);
  return checks.some((check) => check.level === 'fail') ? 1 : 0;
}
