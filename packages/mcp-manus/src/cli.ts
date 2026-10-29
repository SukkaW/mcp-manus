import { parseArgs } from 'node:util';
import { extractErrorMessage } from 'foxts/extract-error-message';
import { runDoctor } from './commands/doctor';
import { runHelp } from './commands/help';
import { runInstall } from './commands/install';
import { runMcp } from './commands/mcp';
import { runSetup } from './commands/setup';
import { HELP_TOPICS } from './guidance';

interface Command {
  summary: string,
  usage: string
}

/** One table drives the overview and every `mcp-manus <command> --help`, so agents can check usage on demand (design D13). */
const COMMANDS: Record<string, Command> = {
  setup: {
    summary: 'Configure the API key source, device ID, defaults and the Manus Project',
    usage: `Usage: mcp-manus setup

Interactive. Chooses the API key source (macOS Keychain or 1Password), reads the Manus Desktop device ID for local tasks, sets the default target, agent profile and effort, and creates or reuses the "Agent Delegations" Manus Project that delegated tasks run in. Writes <root>/.bridge/config.json; the key itself is never stored there. Safe to re-run: current values are the defaults.`
  },
  doctor: {
    summary: 'Check the configuration, credentials and API access',
    usage: `Usage: mcp-manus doctor

Checks the root directory, the config file, the credential source, the API key, Manus API access, the device ID against Manus Desktop, and the Project. Exits 1 when a check fails.`
  },
  install: {
    summary: 'Register the MCP server in Claude Code and Codex and install the skill',
    usage: `Usage: mcp-manus install

Registers this binary as the "manus" stdio MCP server in Claude Code (user scope, via \`claude mcp add\`) and in Codex (via \`codex mcp add\`, plus tool_timeout_sec in ~/.codex/config.toml), and copies the manus-delegate skill to ~/.claude/skills and ~/.agents/skills. A host whose CLI is not on PATH is skipped with the command to run by hand. Re-run after rebuilding or moving this checkout, or after editing the skill. Sets MANUS_MCP_ROOT in both registrations when the root directory is not the default.`
  },
  help: {
    summary: `Print the agent guide (${HELP_TOPICS.join(', ')})`,
    usage: `Usage: mcp-manus help <topic>

Topics:
  overview     The whole guide: when to delegate, targets, profiles, briefs, questions, results
  delegation   The target, working directory, profile, brief and result sections
  questions    Who answers a question from Manus: the agent, or the human
  catalog      Connector IDs, skill IDs, profiles, efforts and the configured defaults, as JSON (calls the Manus API)

The text topics are the manus-delegate skill; the manus_help MCP tool returns the same content.`
  },
  mcp: {
    summary: 'Run as a stdio MCP server (for Claude Code and Codex)',
    usage: `Usage: mcp-manus mcp

Runs the stdio MCP server. Hosts start it from their MCP configuration (see \`mcp-manus install\`); it reads the config and the API key on the first tool call, so \`mcp-manus setup\` takes effect without restarting the host.`
  }
};

const USAGE = `Usage: mcp-manus <command>

Commands:
${Object.entries(COMMANDS).map(([name, command]) => `  ${name.padEnd(8)} ${command.summary}`).join('\n')}

Run mcp-manus <command> --help for details about one command.

Environment:
  MANUS_MCP_ROOT    Root directory (default: ~/Manus MCP)
  MANUS_API_KEY     Use this key instead of the configured source
  MANUS_DEVICE_ID   Override the configured device ID
`;

type ParsedArgs = { command: string | undefined, args: string[], help: boolean } | { error: string };

function parse(argv: readonly string[]): ParsedArgs {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { help: { type: 'boolean', short: 'h' } } });
    return { command: positionals.at(0), args: positionals.slice(1), help: values.help === true };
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

  if (parsed.help && parsed.command !== undefined && Object.hasOwn(COMMANDS, parsed.command)) {
    console.log(COMMANDS[parsed.command].usage);
    return 0;
  }
  if (parsed.help || (parsed.command === 'help' && parsed.args.length === 0)) {
    console.log(USAGE);
    return 0;
  }

  switch (parsed.command) {
    case 'setup':
      return runSetup();
    case 'doctor':
      return runDoctor();
    case 'install':
      return runInstall();
    case 'help':
      return runHelp(parsed.args[0]);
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
