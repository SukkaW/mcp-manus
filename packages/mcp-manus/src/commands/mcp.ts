import process from 'node:process';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describeError } from '../errors';
import { createContextFactory } from '../mcp/context';
import { createServer } from '../mcp/server';

/**
 * Runs the stdio MCP server (design D1, D3). stdout is the protocol channel, so nothing here may
 * print to it; diagnostics go to stderr. The process ends when the client closes stdin.
 */
export function runMcp(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const getContext = createContextFactory(env, { follow: true });
  serveStdio(() => createServer({ getContext }), {
    onerror(error) {
      // eslint-disable-next-line no-console -- stderr is the only diagnostics channel of a stdio server
      console.error(`[mcp-manus] ${describeError(error)}`);
    }
  });
  return Promise.resolve(0);
}
