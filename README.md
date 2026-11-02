# mcp-manus

Use Manus from Claude Code and Codex. mcp-manus is a local MCP server with a CLI: your coding agent hands a task to Manus, Manus works on it with its own models and tools, on this Mac or in its cloud sandbox, and the result comes back to the agent.

## Packages

| Package | Description |
| --- | --- |
| [`mcp-manus`](./packages/mcp-manus) | Local MCP server and CLI |
| [`manus-api`](./packages/manus-api) | Typed client for the Manus API v2 (internal, not published) |

## Requirements

- macOS with Node.js 24 or newer and pnpm.
- A Manus account and an API key from the Manus settings page.
- The key stored in the macOS Keychain or in 1Password (with the 1Password CLI installed).
- For tasks that run on this Mac: Manus Desktop running, with remote control granted to that API key.

## Set up

```bash
pnpm install
pnpm build
```

The command is `packages/mcp-manus/dist/bin.js`. Put a small wrapper named `mcp-manus` on your `PATH` that runs `node <absolute path to dist/bin.js> "$@"`, then:

1. `mcp-manus setup`: choose where the key is stored, confirm the Manus Desktop device, pick the default target and agent profile. It also creates the Manus Project that delegated tasks run in.
2. `mcp-manus doctor`: checks the configuration, the key, API access, the device and the Project.
3. `mcp-manus install`: registers the server as `manus` in Claude Code and Codex and installs the `manus-delegate` skill for both. Restart your sessions afterwards. When `mcp-manus` was installed globally with npm or pnpm, the hosts run its command shim, so later upgrades need no re-run; run it again when the skill changed.

## What the agent can do

| Tool | Purpose |
| --- | --- |
| `manus_delegate` | Start a task and wait for the result |
| `manus_wait` | Wait for one or more running tasks |
| `manus_get` | Read a task's current status and result |
| `manus_reply` | Answer a question from Manus or send a follow-up |
| `manus_confirm` | Approve or reject an action Manus is waiting on |
| `manus_stop` | Stop a running task |
| `manus_delete` | Remove a finished task from Manus; the local record stays |
| `manus_download` | Fetch the files a task produced |
| `manus_help` | The usage guide and the live catalog of connectors, skills and profiles |

Tasks run either on this Mac (`target=local`: files in a working directory, desktop apps, the browser you are logged into) or in the Manus cloud sandbox (`target=sandbox`: keeps running when this Mac sleeps, files come back as downloads). Every task costs Manus credits. The `manus-delegate` skill teaches the agent when to delegate, how to brief Manus, and when a question from Manus must come to you.

## Commands

| Command | Purpose |
| --- | --- |
| `mcp-manus setup` | Interactive configuration |
| `mcp-manus doctor` | Health checks |
| `mcp-manus install` | Register the server and install the skill in Claude Code and Codex |
| `mcp-manus help <topic>` | The agent guide (`overview`, `delegation`, `questions`) or the `catalog` |
| `mcp-manus list [--status <s>] [--since <Nd>]` | Tasks recorded on this Mac |
| `mcp-manus sync <task_id> \| --running` | Refresh local records from Manus |
| `mcp-manus clean --older-than <Nd> [--yes]` | Move finished task folders to the Trash |
| `mcp-manus run`, `get`, `reply` | Drive a task from the terminal |
| `mcp-manus mcp` | Run the MCP server (started by the hosts) |

`mcp-manus <command> --help` describes each command.

## Files and configuration

Everything lives under `~/Manus MCP/` (change it with `MANUS_MCP_ROOT`). Each task gets a folder under `Tasks/<year-month>/` with its report, complete result (`result.json`), transcript and downloaded files. The tools return a short digest of each task and point at that `result.json`. The configuration is `.bridge/config.json`; the API key is never written there.

| Setting | Default | Meaning |
| --- | --- | --- |
| `defaults.target` | `local` | Where tasks run unless the call says otherwise |
| `defaults.agent_profile`, `defaults.effort` | `standard`, none | Manus profile and, for `max`, the effort |
| `defaults.wait_seconds` | `600` | How long a call waits before returning a running task |
| `defaults.locale`, `defaults.share_visibility` | account setting, `private` | Output language and task visibility |
| `defaults.attachments` | `[]` | Absolute paths attached to every delegation, such as a rules file. `MANUS.md` and `AGENTS.md` in the working directory or its repository root are attached on their own |
| `limits.auto_download_max_mb` | `100` | Per-task budget for automatic downloads of sandbox files |
| `limits.max_return_chars` | `10000` | Size cap of a tool result; the full report is on disk |

| Environment variable | Effect |
| --- | --- |
| `MANUS_MCP_ROOT` | Root directory instead of `~/Manus MCP` |
| `MANUS_API_KEY` | Use this key instead of the configured source |
| `MANUS_DEVICE_ID` | Override the configured Manus Desktop device |

## Development

Requires Node.js 24 and pnpm.

```bash
pnpm install
pnpm run build      # build packages consumed through dist (manus-api)
pnpm run typecheck  # tsc --build --noEmit in every package
pnpm run test       # mocha + earl, coverage with nyc
pnpm run lint       # eslint-config-sukka with typed linting
```

## License

MIT.
