import { Argument, Command, CommanderError, InvalidArgumentError, Option } from '@commander-js/extra-typings';
import { AGENT_EFFORTS, AGENT_PROFILES } from 'manus-api';
import picocolors from 'picocolors';
import { runClean } from './commands/clean';
import { runDoctor } from './commands/doctor';
import { runHelp } from './commands/help';
import { runInstall } from './commands/install';
import { parseDuration, runList } from './commands/list';
import { runMcp } from './commands/mcp';
import { runSetup } from './commands/setup';
import { runSync } from './commands/sync';
import { runGet, runReply, runRun } from './commands/task';
import { runWait } from './commands/wait';
import { describeError } from './errors';
import { HELP_TOPICS, PACKAGE_VERSION } from './guidance';

function duration(value: string): number {
  const ms = parseDuration(value);
  // eslint-disable-next-line sukka/prefer-nullthrow -- commander only formats InvalidArgumentError with the option name
  if (ms === undefined) throw new InvalidArgumentError('Takes a number of days or hours, such as 7d or 12h.');
  return ms;
}

function seconds(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new InvalidArgumentError('Takes a whole number of seconds.');
  return parsed;
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** Every command declares its options here, so `mcp-manus <command> --help` stays in step with what it accepts (design D13). */
export function createProgram(exit: (code: number) => void): Command {
  const program = new Command('mcp-manus')
    .description('Use Manus from Claude Code and Codex.')
    .version(PACKAGE_VERSION, '-v, --version', 'Print the installed version')
    .addHelpText('after', `
Environment:
  MANUS_MCP_ROOT    Root directory (default: ~/Manus MCP)
  MANUS_API_KEY     Use this key instead of the configured source
  MANUS_DEVICE_ID   Override the configured device ID`)
    .exitOverride();

  program.command('setup')
    .description('Configure the API key source, device ID, defaults and the Manus Project')
    .addHelpText('after', `
Interactive. Chooses the API key source (macOS Keychain or 1Password), reads the Manus Desktop device ID for local tasks, sets the default target, agent profile and effort, and creates or reuses the "Manus MCP Agent Delegations" Manus Project that delegated tasks run in. Writes <root>/.bridge/config.json; the key itself is never stored there. Safe to re-run: current values are the defaults.`)
    .action(async () => exit(await runSetup()));

  program.command('doctor')
    .description('Check the configuration, credentials and API access')
    .addHelpText('after', `
Checks the root directory, the config file, the credential source, the API key, Manus API access, the device ID against Manus Desktop, and the Project. Exits 1 when a check fails.`)
    .action(async () => exit(await runDoctor()));

  program.command('install')
    .description('Register the MCP server in Claude Code and Codex and install the skill')
    .addHelpText('after', `
Registers this binary as the "manus" stdio MCP server in Claude Code (user scope, via \`claude mcp add\`) and in Codex (via \`codex mcp add\`, plus tool_timeout_sec in ~/.codex/config.toml), and copies the manus-delegate skill to ~/.claude/skills and ~/.agents/skills. A host whose CLI is not on PATH is skipped with the command to run by hand. Re-run after rebuilding or moving this checkout, or after editing the skill. Sets MANUS_MCP_ROOT in both registrations when the root directory is not the default.`)
    .action(async () => exit(await runInstall()));

  program.command('help')
    .description(`Print the agent guide (${HELP_TOPICS.join(', ')})`)
    .addArgument(new Argument('[topic]').choices(HELP_TOPICS))
    .addHelpText('after', `
Topics:
  overview     The whole guide: when to delegate, targets, profiles, briefs, questions, results
  delegation   The target, working directory, profile, brief and result sections
  questions    Who answers a question from Manus: the agent, or the human
  catalog      Connector IDs, skill IDs, profiles, efforts and the configured defaults, as JSON (calls the Manus API)

The text topics are the manus-delegate skill; the manus_help MCP tool returns the same content.`)
    .action(async (topic) => {
      if (topic === undefined) program.help();
      exit(await runHelp(topic));
    });

  program.command('version')
    .description('Print the installed version')
    .action(() => {
      console.log(PACKAGE_VERSION);
    });

  program.command('mcp')
    .description('Run as a stdio MCP server (for Claude Code and Codex)')
    .addHelpText('after', `
Runs the stdio MCP server. Hosts start it from their MCP configuration (see \`mcp-manus install\`); it reads the config and the API key on the first tool call, so \`mcp-manus setup\` takes effect without restarting the host.`)
    .action(async () => exit(await runMcp()));

  program.command('list')
    .description('List the tasks recorded under the root directory')
    .option('--status <status>', 'Keep one status (running, needs_input, needs_confirmation, needs_takeover, completed, failed, stopped, creating, create_failed)')
    .option('--since <Nd|Nh>', 'Keep tasks created in the last N days or hours', duration)
    .addHelpText('after', `
One row per task directory, newest first: created, client, status, profile, credits, title, task_id, directory.`)
    .action(async (options) => exit(await runList({ status: options.status, sinceMs: options.since })));

  program.command('sync')
    .description('Refresh local task records from the Manus API')
    .argument('[task_id]')
    .option('--running', 'Refresh every recorded task whose status is still running or waiting')
    .addHelpText('after', `
Fetches the task's current state and events, updates task.json and, once the task has ended, writes report.md, result.json and transcript.md, exactly like the manus_get tool. Needs the configured API key.`)
    .action(async (taskId, options, command) => {
      if ((taskId === undefined) === (options.running !== true)) command.error('Pass a task_id or --running.');
      exit(await runSync(taskId));
    });

  program.command('wait')
    .description('Wait for running tasks from a background shell, without an API call while the server follows them')
    .argument('<task_id...>')
    .addOption(new Option('--mode <mode>', 'any returns as soon as one task has settled').choices(['any', 'all']).default('all'))
    .option('--timeout <seconds>', 'Give up after this long; the tasks keep running', seconds)
    .addHelpText('after', `
Watches each task's task.json while an mcp-manus server process follows the task (every manus_delegate, manus_reply, manus_confirm or manus_wait that returned status=running starts a follower in the server), so no API key is read while that follower keeps going. Falls back to polling the Manus API, which reads the key, when no live follower is recorded or the follower has stopped for about four minutes. Prints { settled, results } with one digest per task, the same as manus_wait, and exits 0 once every task (with --mode any: one task) has left running and none failed, otherwise 1. Meant for a background shell: start it, keep working, and read its output when it exits.`)
    .action(async (taskIds, options) => exit(await runWait(taskIds, { mode: options.mode, timeoutSeconds: options.timeout })));

  program.command('clean')
    .description('Move finished task directories to the Trash')
    .requiredOption('--older-than <Nd|Nh>', 'Finished tasks whose last sync is older than this age', duration)
    .option('--yes', 'Move them to the Trash instead of listing them')
    .addHelpText('after', `
Lists finished tasks (completed, failed, stopped, create_failed) whose last sync is older than the given age, with their sizes. With --yes each one is moved to ~/.Trash; a task with a git worktree has it removed first, and is skipped when the worktree holds uncommitted changes. Directories you passed as working_directory are never touched.`)
    .action(async (options) => exit(await runClean({ olderThanMs: options.olderThan, yes: options.yes === true })));

  program.command('run')
    .description('Start a task from the terminal (debugging)')
    .requiredOption('--prompt <text>', 'The brief for Manus')
    .option('--title <title>', 'Task title')
    .addOption(new Option('--target <target>').choices(['local', 'sandbox']))
    .option('--dir <path>', 'Absolute working directory for a local task')
    .addOption(new Option('--isolation <isolation>').choices(['shared', 'worktree']))
    .addOption(new Option('--profile <profile>').choices(AGENT_PROFILES))
    .addOption(new Option('--effort <effort>').choices(AGENT_EFFORTS))
    .option('--attach <path>', 'Absolute path of a file to attach; repeatable', collect)
    .option('--wait <seconds>', 'How long to wait before returning a running task', seconds)
    .addHelpText('after', `
Same as the manus_delegate tool, with the result printed as JSON. Exits 1 when the task failed. The task is titled [CLI] and recorded like any other.`)
    .action(async (options) => exit(await runRun({
      prompt: options.prompt,
      title: options.title,
      target: options.target,
      working_directory: options.dir,
      isolation: options.isolation,
      agent_profile: options.profile,
      effort: options.effort,
      attachments: options.attach
    }, options.wait)));

  program.command('get')
    .description('Print a task\'s current result (debugging)')
    .argument('<task_id>')
    .option('--full', 'Add the complete final message')
    .addHelpText('after', `
Same as the manus_get tool: refreshes the record and prints the result as JSON.`)
    .action(async (taskId, options) => exit(await runGet(taskId, options.full === true)));

  program.command('reply')
    .description('Answer a question or send a follow-up (debugging)')
    .argument('<task_id>')
    .argument('<message>')
    .option('--wait <seconds>', 'How long to wait before returning a running task', seconds)
    .addHelpText('after', `
Same as the manus_reply tool: sends the message to the task, waits, and prints the result as JSON.`)
    .action(async (taskId, message, options) => exit(await runReply(taskId, message, options.wait)));

  return program;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let code = 0;
  const program = createProgram((exitCode) => {
    code = exitCode;
  });
  try {
    await program.parseAsync(argv);
    return code;
  } catch (error) {
    // commander has already printed help, the version or its own error message.
    if (error instanceof CommanderError) return error.exitCode;
    // Every command fails with one line and exit 1; stack traces stay out of the terminal.
    console.error(picocolors.red(describeError(error)));
    return 1;
  }
}
