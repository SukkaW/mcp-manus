import { parseArgs } from 'node:util';
import { extractErrorMessage } from 'foxts/extract-error-message';
import { runDoctor } from './commands/doctor';
import { runMcp } from './commands/mcp';
import { runSetup } from './commands/setup';

const USAGE = `Usage: mcp-manus <command>

Commands:
  setup    Configure the API key source, device ID and defaults
  doctor   Check the configuration, credentials and API access
  mcp      Run as a stdio MCP server (for Claude Code and Codex)

Environment:
  MANUS_MCP_ROOT    Root directory (default: ~/Manus MCP)
  MANUS_API_KEY     Use this key instead of the configured source
  MANUS_DEVICE_ID   Override the configured device ID
`;

type ParsedArgs = { command: string | undefined, help: boolean } | { error: string };

function parse(argv: readonly string[]): ParsedArgs {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { help: { type: 'boolean', short: 'h' } } });
    return { command: positionals.at(0), help: values.help === true };
  } catch (error) {
    return { error: extractErrorMessage(error) ?? 'Invalid arguments' };
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parse(argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    console.error(USAGE);
    return 1;
  }

  if (parsed.help || parsed.command === 'help') {
    console.log(USAGE);
    return 0;
  }

  switch (parsed.command) {
    case 'setup':
      return runSetup();
    case 'doctor':
      return runDoctor();
    case 'mcp':
      return runMcp();
    case undefined:
      console.error(USAGE);
      return 1;
    default:
      console.error(`Unknown command "${parsed.command}".\n`);
      console.error(USAGE);
      return 1;
  }
}
