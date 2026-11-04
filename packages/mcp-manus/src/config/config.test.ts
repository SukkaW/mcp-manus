import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { ConfigError, defaultConfig, loadConfig, resolveDeviceId, saveConfig } from './config';
import { resolvePaths } from './paths';

describe('config', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mcp-manus-config-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('builds the defaults of design 6.3', () => {
    expect(defaultConfig()).toEqual({
      version: 1,
      device_id: null,
      project_id: null,
      credentials: {
        source: 'keychain',
        keychain: { service: 'mcp-manus', account: 'default' },
        onepassword: { reference: null, account: null, method: 'cli', op_path: null }
      },
      defaults: {
        target: 'local',
        agent_profile: 'standard',
        effort: null,
        interactive_mode: true,
        isolation: 'shared',
        wait_seconds: 600,
        locale: null,
        share_visibility: 'private',
        attachments: []
      },
      limits: { max_return_chars: 10000, auto_download_max_mb: 100, poll_budget_per_min: 60 }
    });
  });

  it('resolves the root from MANUS_MCP_ROOT', () => {
    const paths = resolvePaths({ MANUS_MCP_ROOT: '/tmp/x/Root' });
    expect(paths.root).toEqual('/tmp/x/Root');
    expect(paths.configFile).toEqual('/tmp/x/Root/.bridge/config.json');
    expect(resolvePaths({}).root.endsWith('/Manus MCP')).toEqual(true);
  });

  it('returns undefined when there is no config file', async () => {
    expect(await loadConfig(resolvePaths({ MANUS_MCP_ROOT: path.join(dir, 'missing') }))).toEqual(undefined);
  });

  it('round-trips through an atomic write and creates the layout marker', async () => {
    const paths = resolvePaths({ MANUS_MCP_ROOT: path.join(dir, 'root') });
    const config = defaultConfig();
    config.device_id = 'dev-1';
    config.credentials.source = '1password';
    config.credentials.onepassword.reference = 'op://vault/item/api key';

    await saveConfig(paths, config);

    expect(await loadConfig(paths)).toEqual(config);
    expect((await stat(paths.root)).mode & 0o777).toEqual(0o700);
    expect(JSON.parse(await readFile(paths.layoutFile, 'utf8'))).toEqual({ layout_version: 1 });
  });

  it('fills in missing fields of a partial file', async () => {
    const paths = resolvePaths({ MANUS_MCP_ROOT: path.join(dir, 'partial') });
    await mkdir(paths.bridgeDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ version: 1, defaults: { target: 'sandbox' } }));

    const config = await loadConfig(paths);
    expect(config?.defaults.target).toEqual('sandbox');
    expect(config?.defaults.agent_profile).toEqual('standard');
    expect(config?.credentials.keychain.service).toEqual('mcp-manus');
  });

  it('rejects invalid JSON and invalid values with ConfigError', async () => {
    const paths = resolvePaths({ MANUS_MCP_ROOT: path.join(dir, 'invalid') });
    await mkdir(paths.bridgeDir, { recursive: true });

    await writeFile(paths.configFile, '{');
    await expect(loadConfig(paths)).toBeRejectedWith(ConfigError, 'not valid JSON');

    await writeFile(paths.configFile, JSON.stringify({ version: 1, defaults: { wait_seconds: -1 } }));
    await expect(loadConfig(paths)).toBeRejectedWith(ConfigError, 'wait_seconds');
  });

  it('cuts a wait_seconds above the cap to the cap', async () => {
    const paths = resolvePaths({ MANUS_MCP_ROOT: path.join(dir, 'long-wait') });
    await mkdir(paths.bridgeDir, { recursive: true });
    const cases = [[840, 840], [841, 840], [1800, 840]];
    for (let i = 0, len = cases.length; i < len; i++) {
      // eslint-disable-next-line no-await-in-loop -- one file at a time
      await writeFile(paths.configFile, JSON.stringify({ version: 1, defaults: { wait_seconds: cases[i][0] } }));
      // eslint-disable-next-line no-await-in-loop -- see above
      expect((await loadConfig(paths))?.defaults.wait_seconds).toEqual(cases[i][1]);
    }
  });

  it('lets MANUS_DEVICE_ID override the configured device', () => {
    const config = defaultConfig();
    config.device_id = 'from-config';
    expect(resolveDeviceId(config, {})).toEqual('from-config');
    expect(resolveDeviceId(config, { MANUS_DEVICE_ID: 'from-env' })).toEqual('from-env');
    expect(resolveDeviceId(defaultConfig(), {})).toEqual(null);
  });
});
