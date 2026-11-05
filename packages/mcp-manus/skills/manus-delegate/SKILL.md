---
name: manus-delegate
description: Run tasks on Manus, a separate agent harness with its own models, MCP connectors, Computer Use, cloud sandbox and remote control of potentially other computers, through the manus_* MCP tools. Use when a request needs a desktop app or a logged-in browser, long multi-source research, a generated document, slide deck, image or website, a Manus connector such as Gmail or Notion, a long job that must outlive this session, or several independent long tasks in parallel; also when a Manus task reports needs_input, needs_confirmation or a question. Not for small code edits, quick file reads or searches, or work that needs tight back-and-forth with this conversation.
---

# Working with Manus

Manus is a separate agent harness, not one of your tools. It has its own large language models, MCP connectors, Computer Use, a cloud sandbox and, through Manus Desktop, control of this Mac. The `manus_*` tools of the `manus` MCP server let you run tasks on it the way the Codex plugin runs tasks on Codex from Claude Code, or the Claude plugin from Codex: you send a self-contained brief, Manus works with its own model and tools on this Mac (`target=local`) or in its sandbox (`target=sandbox`), and the result comes back here. Every task costs the user Manus credits.

## Tools

| Tool             | Use it to                                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manus_delegate` | Start a task and wait for its result.                                                                                                                |
| `manus_wait`     | Wait for up to 8 running tasks, `mode=any` or `all`.                                                                                                 |
| `manus_get`      | Read the current status without waiting; `detail=summary` returns the whole result inline, `detail=full` adds the final message.                     |
| `manus_reply`    | Answer a question or send a follow-up to the same task.                                                                                              |
| `manus_confirm`  | Approve or reject an action Manus is waiting on.                                                                                                     |
| `manus_stop`     | Stop a running task; `manus_reply` can continue it later.                                                                                            |
| `manus_delete`   | Remove a finished task from Manus once its result is recorded; the local record stays.                                                               |
| `manus_download` | Fetch artifacts of a finished task to this Mac.                                                                                                      |
| `manus_help`     | `overview`, `delegation`, `questions`: this guide. `catalog`: connector IDs, skill IDs, profiles, the configured defaults and the mcp-manus version. |

`manus_delegate`, `manus_get`, `manus_reply` and `manus_confirm` return a digest: `task_id`, `title`, `status`, `task_url`, `summary` (cut at 500 characters), `pending`, `result_counts`, `changed_file_count`, `artifact_count`, `notes`, `result_path`. `manus_wait` returns `{ settled, results: [...] }`: the task_ids that are no longer running, and one digest per task in input order. `result_path` is `result.json` in `task_dir`, the complete result of the latest settled round: `status`, `task_id`, `task_url`, `task_dir`, `target`, `working_directory`, `agent_profile`, `effort`, `credits`, `summary` (with the final message), `result`, `changed_files`, `artifacts`, `open_questions`, `pending`, `notes`, `next`; it is null while the task runs. `manus_stop`, `manus_download` and `manus_get` with `detail=summary` or `full` return that complete result inline. `next` says what to do with that status.

Statuses: `completed`, `running`, `needs_input`, `needs_confirmation`, `needs_takeover`, `failed`, `stopped`.

## Checking current usage

The MCP server binary is also a CLI that carries this guide. Run `mcp-manus --help` for the commands, `mcp-manus --version` for the installed version, `mcp-manus <command> --help` for one command's options, and `mcp-manus help <topic>` for this guide (`overview`, `delegation`, `questions`) or the live `catalog`. When `mcp-manus` is not on PATH, run the command registered for the `manus` MCP server (`node .../dist/bin.js`) with the same arguments. `manus_help` returns the same text without leaving the conversation. Prefer these over memory when tool arguments or behavior matter.

## When to delegate

- Work that needs a desktop app, Computer Use or the user's logged-in browser sessions.
- Long research across many sources that ends in a report.
- Generating documents, slide decks, images or websites.
- Anything that needs a Manus connector (Gmail, Notion and others) or a Manus skill. IDs come from `manus_help topic=catalog`.
- Long jobs that must keep running after this session ends (`target=sandbox`).
- Several independent long tasks that can run in parallel while you continue here.

## When not to delegate

- Small code edits, quick reads or searches. Your own tools are faster and free.
- Work that needs tight iteration with this conversation. Manus does not see it.
- Anything you can finish yourself in a few minutes. Delegation costs credits and minutes of latency.

## Choose the target

|                                                        | `local`                                                                                                                                         | `sandbox`                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Files                                                  | Reads and writes inside `working_directory` on this Mac                                                                                         | Its own filesystem; files come back as artifacts |
| Desktop apps, Computer Use, the user's browser logins  | Yes                                                                                                                                             | No                                               |
| Web browsing and research                              | Yes                                                                                                                                             | Yes                                              |
| Keeps running when this Mac sleeps or the session ends | No                                                                                                                                              | Yes                                              |
| Needs                                                  | Manus Desktop running on this Mac with remote control granted to the API key, and a configured device (`local_target_available` in the catalog) | Nothing on this Mac                              |

Pick `local` when the task must touch this Mac's files, apps or logins. Pick `sandbox` when it does not, when it may be risky, or when it runs for a long time. The configured default is `defaults.target` in the catalog.

## Choose the working directory

- The task changes the current project: pass the project's absolute path as `working_directory`. Manus writes straight into it, so make sure uncommitted work is safe first and review `changed_files` afterwards.
- The task is unrelated to a project: omit `working_directory`. The bridge creates an isolated `workspace/` inside `task_dir`.
- `working_directory` is for `local` only. `isolation=worktree` checks out a new branch `manus/<id>` of that repository into a git worktree under `task_dir` and works there; `working_directory` must be inside a git repository. `shared` (the default) works directly in `working_directory`.
- Manus may create a `.manus/` directory inside the working directory. Add it to `.gitignore` in repositories you pass.

## Choose the profile and effort

| `agent_profile`      | Use for                                             |
| -------------------- | --------------------------------------------------- |
| `lite`               | Simple, clearly specified tasks                     |
| `standard` (default) | Most work                                           |
| `max`                | Hard problems; the only profile that takes `effort` |

`effort` with `max`: `medium` for tasks that need a few more steps, `high` for complex analysis, `extra` is the Manus default, `ultra` only for the hardest problems (slowest, most credits). Passing `effort` alone implies `max`. The result reports the actual profile; free accounts are downgraded to `lite`, and `notes` says so.

## Write the brief

Manus does not see this conversation. The `prompt` is the whole brief:

1. The goal, in one or two sentences.
2. Context Manus cannot know: paths, URLs, names, decisions already made.
3. Constraints: what not to touch, sources or tools to prefer, deadlines.
4. Acceptance criteria and the expected output: a file, a report, a change set.
5. What to do when something is unclear: make a stated assumption, or stop and ask.

Options:

- `attachments`: absolute paths of files Manus needs, at most 20. They are uploaded to the task (Manus keeps them 48 hours), so they stay readable if Manus moves the task to another machine; `local` tasks also get the paths to the live copies. Two kinds of files are attached on their own and must not be listed again: the files in `defaults.attachments` of the mcp-manus config, and `MANUS.md` or `AGENTS.md` in `working_directory` or at its repository root (`CLAUDE.md` is not). The result's `notes` names them.
- `output_schema`: a JSON Schema when you need a machine-readable `result` (root object, every property in `required`, `additionalProperties: false`, at most 4 nesting levels).
- `connectors`, `enable_skills`, `force_skills`: IDs from the catalog.
- `task_references`: up to 20 earlier Manus task IDs to consult.
- `title`: short; it names the task in Manus and the local task directory.
- `wait_seconds`: how long the call blocks (default from config, normally 600). Ignored on the MCP tasks path.

Waiting:

- Claude Code with MCP tasks: `manus_delegate`, `manus_reply` and `manus_confirm` return a task handle at once, the host polls, and the same digest arrives when the task settles. Keep working meanwhile.
- Otherwise the call blocks for `wait_seconds` and returns `status=running` when the task is still going. Continue with `manus_wait` or `manus_get`.
- Several tasks in parallel: call `manus_delegate` once per task with `wait_seconds=0`, then `manus_wait` with every `task_id` and `mode=any`, handle whichever settled, repeat.
- Without blocking this session: call `manus_delegate` with `wait_seconds=0`, invoke `mcp-manus` CLI with `mcp-manus wait <task_id>... [--mode any|all] [--timeout N]` as a background shell command, and you can keep working, and read its output when the shell exits. The server that started the task keeps syncing it while it runs, so the command reads no API key while that server keeps following it (once it stops, `wait` says so on stderr and polls the API itself); it prints the same `{ settled, results }` as `manus_wait` and exits 0 once the task has left `running`, or 1 when a task failed, `--timeout` ran out first, or the wait itself failed.

## Questions from Manus

`status=needs_input` means Manus stopped with a question in `pending` (`text`, `options`, `requires_human`). Most questions belong to the human: relay the question and its options as Manus wrote them, add your recommendation, and wait for the answer. Answer yourself only when the answer is already settled, and then tell the human what you answered.

| Answer it yourself, and say so                                                  | Relay it to the human                                                            |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| The answer is in this conversation, the repository or your earlier instructions | It depends on the user's preference or a trade-off with no basis in your context |
| A low-risk technical choice that can be changed later                           | Accounts, logins, verification codes, payments                                   |
| A clarification of something the brief already says                             | Sending, deleting, publishing or other irreversible actions                      |
|                                                                                 | Anything that changes scope, budget or time                                      |
|                                                                                 | Privacy, legal or security matters                                               |
|                                                                                 | You are not sure                                                                 |

`pending.requires_human=true` always goes to the human. When in doubt, relay. Then call `manus_reply(task_id, message)`; the same task continues with its context.

`status=needs_confirmation`: show the pending action to the human, then call `manus_confirm(task_id, event_id, decision)` with `approve` or `reject`. `status=needs_takeover`: the human must act in the Manus app or Manus Desktop; call `manus_get` afterwards.

## Read the result

- The digest first. Open `result_path` only for what the digest leaves out (the full `summary`, `result`, `changed_files`, `artifacts`, `open_questions`), and read just the fields you need, for example with `jq`. Verify important changes yourself: run the tests, read the diff.
- `result` holds the structured output when you passed `output_schema`. The digest's `result_counts` has one entry per array in it: `count`, and under `by` the items per value of each `enum` property your schema gives the array's items.
- `artifacts` lists produced files. Sandbox artifacts are downloaded into `task_dir/outputs/` up to the configured budget (`local_path` is set); fetch the rest, or a copy into another folder, with `manus_download`. Download links expire after 48 hours.
- `open_questions` are points Manus raised without blocking. Tell the user.
- `notes` explains downgrades, skipped downloads and other deviations.
- `credits` is what the task has consumed so far, also while it is still running.
- `status=failed` means Manus declared it could not finish or stopped on an error. The reason is in `summary`, or in `notes` when Manus also left a summary; Manus does not always give one. Continue with `manus_reply` or start over with a sharper brief.
- The full report is `report.md` next to `result.json`, the whole conversation is `transcript.md`, and `task_url` opens the task in Manus.

## Cost and limits

- Each task costs Manus credits; `max` and higher efforts cost more. Do not delegate work you can do yourself in a few minutes.
- Keep roughly 8 tasks in flight at most; the Manus rate limit counts per user.
- `manus_stop` stops a task that went wrong; `manus_reply` can resume it.
- Keep the user's Manus task list clean: once a task's result is read and recorded, remove throwaway and smoke tasks with `manus_delete`. Keep tasks the user may want to open in Manus later. Deletion is irreversible in Manus; the local record under `task_dir` stays.
- Never put secrets into a brief or an attachment. Manus asks when it needs credentials, and the human enters them.
