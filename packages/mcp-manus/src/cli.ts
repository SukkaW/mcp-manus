import { extractErrorMessage } from 'foxts/extract-error-message';
import { runClean } from './commands/clean';
import { runDoctor } from './commands/doctor';
import { runHelp } from './commands/help';
import { runInstall } from './commands/install';
import { runList } from './commands/list';
import { runMcp } from './commands/mcp';
import { runSetup } from './commands/setup';
import { runSync } from './commands/sync';
import { runGet, runReply, runRun } from './commands/task';
import { HELP_TOPICS, packageVersion } from './guidance';

interface Command {
  summary: string,
  usage: string
}

/** One table drives the overview and every `mcp-manus <command> --help`, so agents can check usage on demand (design D13). */
const COMMANDS: Record<string, Command> = {
  setup: {
    summary: 'Configure the API key source, device ID, defaults and the Manus Project',
    usage: `Usage: mcp-manus setup

Interactive. Chooses the API key source (macOS Keychain or 1Password), reads the Manus Desktop device ID for local tasks, sets the default target, agent profile and effort, and creates or reuses the "Manus MCP Agent Delegations" Manus Project that delegated tasks run in. Writes <root>/.bridge/config.json; the key itself is never stored there. Safe to re-run: current values are the defaults.`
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
  },
  list: {
    summary: 'List the tasks recorded under the root directory',
    usage: `Usage: mcp-manus list [--status <status>] [--since <Nd|Nh>]

One row per task directory, newest first: created, client, status, profile, title, task_id, directory. --status keeps one status (running, needs_input, needs_confirmation, needs_takeover, completed, failed, stopped, creating, create_failed); --since keeps tasks created in the last N days or hours.`
  },
  sync: {
    summary: 'Refresh local task records from the Manus API',
    usage: `Usage: mcp-manus sync <task_id> | --running

Fetches the task's current state and events, updates task.json and, once the task has ended, writes report.md, result.json and transcript.md, exactly like the manus_get tool. --running does this for every recorded task whose status is still running or waiting. Needs the configured API key.`
  },
  clean: {
    summary: 'Move finished task directories to the Trash',
    usage: `Usage: mcp-manus clean --older-than <Nd|Nh> [--yes]

Lists finished tasks (completed, failed, stopped, create_failed) whose last sync is older than the given age, with their sizes. With --yes each one is moved to ~/.Trash; a task with a git worktree has it removed first, and is skipped when the worktree holds uncommitted changes. Directories you passed as working_directory are never touched.`
  },
  run: {
    summary: 'Start a task from the terminal (debugging)',
    usage: `Usage: mcp-manus run --prompt <text> [--title <t>] [--target local|sandbox] [--dir <abs path>] [--isolation shared|worktree] [--profile lite|standard|max] [--effort medium|high|extra|ultra] [--attach <abs path>]... [--wait <seconds>]

Same as the manus_delegate tool, with the result printed as JSON. Exits 1 when the task failed. The task is titled [CLI] and recorded like any other.`
  },
  get: {
    summary: 'Print a task\'s current result (debugging)',
    usage: `Usage: mcp-manus get <task_id> [--full]

Same as the manus_get tool: refreshes the record and prints the result as JSON; --full adds the complete final message.`
  },
  reply: {
    summary: 'Answer a question or send a follow-up (debugging)',
    usage: `Usage: mcp-manus reply <task_id> <message> [--wait <seconds>]

Same as the manus_reply tool: sends the message to the task, waits, and prints the result as JSON.`
  }
};

const USAGE = `Usage: mcp-manus <command>

Commands:
${Object.entries(COMMANDS).map(([name, command]) => `  ${name.padEnd(8)} ${command.summary}`).join('\n')}

Run mcp-manus <command> --help for details about one command, mcp-manus --version for the installed version.

Environment:
  MANUS_MCP_ROOT    Root directory (default: ~/Manus MCP)
  MANUS_API_KEY     Use this key instead of the configured source
  MANUS_DEVICE_ID   Override the configured device ID
`;

const HELP_FLAGS = new Set(['--help', '-h']);
const VERSION_FLAGS = new Set(['--version', '-v']);

/** The command is the first bare word; everything else goes to the command, which parses its own options. */
function parse(argv: readonly string[]): { command: string | undefined, args: string[], help: boolean } {
  const command = argv.find((arg) => arg[0] !== '-');
  const args: string[] = [];
  let help = false;
  let commandSeen = false;
  for (let i = 0, len = argv.length; i < len; i++) {
    if (HELP_FLAGS.has(argv[i])) help = true;
    else if (!commandSeen && argv[i] === command) commandSeen = true;
    else args.push(argv[i]);
  }
  return { command, args, help };
}

const NO_ARGUMENTS = new Set(['setup', 'doctor', 'install', 'mcp']);

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parse(argv);

  if (parsed.command === undefined && argv.some((arg) => VERSION_FLAGS.has(arg))) {
    console.log(packageVersion());
    return 0;
  }
  if (parsed.help && parsed.command !== undefined && Object.hasOwn(COMMANDS, parsed.command)) {
    console.log(COMMANDS[parsed.command].usage);
    return 0;
  }
  if (parsed.help || (parsed.command === 'help' && parsed.args.length === 0)) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.command !== undefined && NO_ARGUMENTS.has(parsed.command) && parsed.args.length > 0) {
    console.error(`mcp-manus ${parsed.command} takes no arguments.\n`);
    console.error(COMMANDS[parsed.command].usage);
    return 1;
  }

  try {
    switch (parsed.command) {
      case 'setup':
        return await runSetup();
      case 'doctor':
        return await runDoctor();
      case 'install':
        return await runInstall();
      case 'help':
        return await runHelp(parsed.args[0]);
      case 'list':
        return await runList(parsed.args);
      case 'sync':
        return await runSync(parsed.args);
      case 'clean':
        return await runClean(parsed.args);
      case 'run':
        return await runRun(parsed.args);
      case 'get':
        return await runGet(parsed.args);
      case 'reply':
        return await runReply(parsed.args);
      case 'mcp':
        return await runMcp();
      case undefined:
        console.error(USAGE);
        return 1;
      default:
        console.error(`Unknown command "${parsed.command}".\n`);
        console.error(USAGE);
        return 1;
    }
  } catch (error) {
    // Every command fails with one line and exit 1; stack traces stay out of the terminal.
    console.error(extractErrorMessage(error) ?? 'Unknown error');
    return 1;
  }
}
