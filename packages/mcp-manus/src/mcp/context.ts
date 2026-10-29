import { createPollQueue, ManusClient } from 'manus-api';
import { loadConfig } from '../config/config';
import type { BridgeConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { createCredentialProvider } from '../credentials';
import { normalizeClientName } from '../records/layout';
import type { ClientName } from '../records/layout';
import { BridgeError } from '../bridge/delegate';
import type { BridgeContext } from '../bridge/delegate';

export interface McpClientInfo {
  name?: string,
  version?: string
}

export type ContextFactory = (clientInfo: McpClientInfo | undefined) => Promise<BridgeContext>;

interface SharedState {
  config: BridgeConfig,
  paths: BridgePaths,
  client: ManusClient
}

const CLIENT_LABELS: Record<ClientName, string | undefined> = { claude: 'Claude', codex: 'Codex', cli: 'CLI', other: undefined };

export function clientLabel(name: ClientName, rawName: string | undefined): string {
  return CLIENT_LABELS[name] ?? rawName ?? 'MCP';
}

/**
 * Config, credentials and the API client are created once per process, on the first tool call,
 * so starting the server never reads the API key (design D15.1). A failed load is retried on the
 * next call, so `mcp-manus setup` takes effect without restarting the client.
 */
export function createContextFactory(env: NodeJS.ProcessEnv): ContextFactory {
  let shared: Promise<SharedState> | undefined;

  const load = async (): Promise<SharedState> => {
    const paths = resolvePaths(env);
    const config = await loadConfig(paths);
    if (!config) throw new BridgeError(`mcp-manus is not configured (no ${paths.configFile}). Run \`mcp-manus setup\` first.`);
    const provider = createCredentialProvider(config.credentials, { env });
    const client = new ManusClient({
      getApiKey: () => provider.getApiKey(),
      onUnauthorized: () => provider.invalidate(),
      pollQueue: createPollQueue(config.limits.poll_budget_per_min)
    });
    return { config, paths, client };
  };

  return async (clientInfo) => {
    shared ??= load().catch((error: unknown) => {
      shared = undefined;
      throw error;
    });
    const base = await shared;
    const clientName = normalizeClientName(clientInfo?.name);
    return {
      ...base,
      env,
      clientName,
      clientVersion: clientInfo?.version ?? null,
      clientLabel: clientLabel(clientName, clientInfo?.name)
    };
  };
}
