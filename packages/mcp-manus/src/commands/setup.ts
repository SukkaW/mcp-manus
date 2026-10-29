/* eslint-disable no-console -- CLI output */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import process, { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { writeFile } from 'atomically';
import { AGENT_EFFORTS, AGENT_PROFILES, ManusClient } from 'manus-api';
import { defaultConfig, loadConfig, saveConfig } from '../config/config';
import { readDesktopDeviceId } from '../config/device';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { createCredentialProvider } from '../credentials';
import { findOp, listOpAccounts } from '../credentials/onepassword';
import { describeError } from '../errors';
import { PROJECT_INSTRUCTION, PROJECT_NAME } from '../guidance';

async function createProject(client: ManusClient): Promise<string> {
  const { project } = await client.projectCreate({ name: PROJECT_NAME, instruction: PROJECT_INSTRUCTION });
  console.log(`Created Manus Project "${PROJECT_NAME}" (${project.id})`);
  return project.id;
}

const ROOT_README = `# Manus MCP

Files kept by mcp-manus, the bridge between Claude Code or Codex and Manus.

- \`Tasks/<year-month>/<task>/\`: one folder per delegated task. \`task.json\` holds the metadata, \`report.md\` the final report, \`result.json\` the structured result, \`transcript.md\` the whole conversation. Local tasks work in \`workspace/\` or \`worktree/\` when no directory was given; sandbox tasks download their files into \`outputs/\`.
- \`.bridge/\`: configuration (\`config.json\`, which never holds the API key), the task index, the audit log, run logs kept for 14 days, and lock files. Managed by mcp-manus.

Any task folder can be deleted; the task itself stays in Manus. \`mcp-manus list\` shows the tasks recorded here, \`mcp-manus clean --older-than 30d\` lists finished tasks older than 30 days and moves them to the Trash with \`--yes\`, and \`mcp-manus doctor\` checks this directory.
`;

/** Written once; the user may edit it afterwards (design D14.1). */
export async function ensureRootReadme(paths: BridgePaths): Promise<boolean> {
  const file = path.join(paths.root, 'README.md');
  try {
    await stat(file);
    return false;
  } catch {
    await writeFile(file, ROOT_README, { mode: 0o600 });
    return true;
  }
}

/** Interactive first-time configuration (design D15.3 and 6.3). Reads the key once to validate it; never prints or stores it. */
export async function runSetup(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const paths = resolvePaths(env);
  const config = await loadConfig(paths) ?? defaultConfig();
  const rl = createInterface({ input: stdin, output: stdout });
  // Closing stdin (Ctrl-D, or a pipe running dry) must end setup with an error, not a silent exit 0.
  const closed = new AbortController();
  rl.once('close', () => closed.abort());

  const ask = async (question: string, fallback = ''): Promise<string> => {
    const answer = (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `, { signal: closed.signal })).trim();
    return answer || fallback;
  };
  const choose = async <T extends string>(question: string, options: readonly T[], fallback: T): Promise<T> => {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- interactive prompt
      const answer = await ask(`${question} (${options.join('/')})`, fallback);
      if ((options as readonly string[]).includes(answer)) return answer as T;
      console.log(`Choose one of: ${options.join(', ')}`);
    }
  };

  try {
    console.log(`Config file: ${paths.configFile}`);

    config.credentials.source = await choose('API key source', ['keychain', '1password'], config.credentials.source);

    if (config.credentials.source === '1password') {
      const { onepassword } = config.credentials;
      let opPath = await findOp(onepassword.op_path, env);
      if (!opPath) {
        opPath = await ask('op was not found. Path to the 1Password CLI binary');
        onepassword.op_path = opPath;
      }

      const accounts = await listOpAccounts(opPath);
      if (accounts.length > 1) {
        console.log('1Password accounts:');
        for (let i = 0, len = accounts.length; i < len; i++) {
          const account = accounts[i];
          console.log(`  ${i + 1}. ${account.url ?? ''}  ${account.email ?? ''}  user ${account.user_uuid ?? ''}`);
        }
        const current = accounts.findIndex((account) => onepassword.account !== null && [account.url, account.user_uuid, account.account_uuid].includes(onepassword.account));
        const picked = accounts.at(Number(await ask('Account number', current === -1 ? '' : String(current + 1))) - 1);
        if (!picked) {
          console.error('No such account.');
          return 1;
        }
        // The user ID is unambiguous even when two accounts share a sign-in address.
        onepassword.account = picked.user_uuid ?? picked.account_uuid ?? picked.url ?? null;
      } else {
        onepassword.account = null;
      }

      onepassword.reference = await ask('Secret reference (op://<vault>/<item>/<field>)', onepassword.reference ?? '');
    } else {
      const { service, account } = config.credentials.keychain;
      console.log('Store the key in the macOS Keychain from your own terminal (the input is hidden):');
      console.log(`\n  security add-generic-password -U -s ${service} -a ${account} -w\n`);
      await ask('Press Enter when done');
    }

    const provider = createCredentialProvider(config.credentials, { env });
    console.log(provider.source === 'env'
      ? 'MANUS_API_KEY is set; validating that key instead of the configured source.'
      : `Reading the key from ${provider.source}${provider.source === '1password' ? ' (approve the 1Password prompt if it appears)' : ''}...`);
    await provider.getApiKey();

    const client = new ManusClient({ getApiKey: () => provider.getApiKey() });
    const me = await client.userMe();
    console.log(`Manus API: ok, ${me.name ? `${me.name} (${me.user_id})` : me.user_id}`);

    let desktop: string | undefined;
    try {
      desktop = await readDesktopDeviceId();
    } catch {
      // Desktop storage unreadable; the user types the ID instead
    }
    if (desktop) console.log(`Manus Desktop on this Mac reports device ID ${desktop}`);
    const deviceId = await ask('Device ID for local tasks (empty to skip)', config.device_id ?? desktop ?? '');
    config.device_id = deviceId || null;

    config.defaults.target = await choose('Default target', ['local', 'sandbox'], config.defaults.target);
    config.defaults.agent_profile = await choose('Default agent profile', AGENT_PROFILES, config.defaults.agent_profile);
    if (config.defaults.agent_profile === 'max') {
      const effort = await choose('Default effort for max', [...AGENT_EFFORTS, 'none'], config.defaults.effort ?? 'none');
      config.defaults.effort = effort === 'none' ? null : effort;
    } else {
      config.defaults.effort = null;
    }

    // Every delegated task runs in one Manus Project whose instruction tells Manus it works for an
    // agent (design D9). The API cannot change an instruction, so refreshing it means a new Project.
    if (config.project_id) {
      const action = await choose(`Manus Project ${config.project_id}: keep it, or create a new "${PROJECT_NAME}" with the current instruction`, ['keep', 'create'], 'keep');
      if (action === 'create') config.project_id = await createProject(client);
    } else {
      const existing = (await client.projectList()).data.find((project) => project.name === PROJECT_NAME);
      if (existing) {
        const action = await choose(`Found Manus Project "${PROJECT_NAME}" (${existing.id}): reuse it, or create a new one`, ['reuse', 'create'], 'reuse');
        config.project_id = action === 'reuse' ? existing.id : await createProject(client);
      } else {
        config.project_id = await createProject(client);
      }
    }

    await saveConfig(paths, config);
    await ensureRootReadme(paths);
    console.log(`Saved ${paths.configFile}`);
    console.log('Next: run `mcp-manus doctor`.');
    return 0;
  } catch (error) {
    console.error(closed.signal.aborted ? 'Input closed before setup finished. Nothing was saved.' : describeError(error));
    return 1;
  } finally {
    rl.close();
  }
}
