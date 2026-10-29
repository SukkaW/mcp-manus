import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_ROOT_DIR_NAME = 'Manus MCP';

/** Root directory layout (design D14). The config lives inside the root, so only `MANUS_MCP_ROOT` can move it. */
export interface BridgePaths {
  root: string,
  bridgeDir: string,
  configFile: string,
  layoutFile: string,
  tmpDir: string,
  tasksDir: string
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): BridgePaths {
  const root = env.MANUS_MCP_ROOT ? path.resolve(env.MANUS_MCP_ROOT) : path.join(homedir(), DEFAULT_ROOT_DIR_NAME);
  const bridgeDir = path.join(root, '.bridge');
  return {
    root,
    bridgeDir,
    configFile: path.join(bridgeDir, 'config.json'),
    layoutFile: path.join(bridgeDir, 'layout.json'),
    tmpDir: path.join(bridgeDir, 'tmp'),
    tasksDir: path.join(root, 'Tasks')
  };
}
