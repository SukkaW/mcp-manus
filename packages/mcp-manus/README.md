# mcp-manus

Fancy the power of [Manus](https://manus.im) and [Manus Studio](https://manus.im/desktop), but just can't give up your current agent harness?

With `mcp-manus`, you can now seamlessly leverage Manus' full and advanced capabilities into your existing workflow. You can just ask Manus to perform tasks directly in your existing agent harness:

- Ask Manus to perform wide and deep research, investigation and analysis and provide comprehensive reports back to your agent.
- Perform complex E2E (end-to-end) automation tests by delegating your test execution to Manus and its Computer Use.
- Run un-trusted code, scripts, commands safely in Manus' controlled and isolated Cloud Sandbox environment.
- Deploy a website alongside its backend infrastructure onto Manus' web hosting platform.
- ...and more for you to discover!

## Disclaimer

`MANUS` is the registered trademark owned by Butterfly Effect Pte. Ltd.

The `mcp-manus` project is an independent implementation and is not affiliated with Butterfly Effect Pte. Ltd., and is not an official product or project of the Manus.

The `mcp-manus` project is strictly relies on the [Manus API v2](https://open.manus.im/docs/v2/introduction), the official public API provided by Manus, for all its functionality. The `mcp-manus` project never uses any private or undocumented APIs or any illicit or unsupported means to interact with Manus.

## Set up

Install `mcp-manus` globally:

```bash
# npm
npm install mcp-manus -g
# yarn
yarn global add mcp-manus
# pnpm
pnpm install mcp-manus -g
```

Generate a Manus API key at [Manus Developers Settings](https://manus.im/app#settings/developers). Keep the API key safe, as it will be required during the setup process.

Run the following command in your terminal to start the setup process:

```bash
mcp-manus setup
```

During the setup process, you will be asked to choose where the API key is stored. `mcp-manus` supports storing your API key securely in the macOS Keychain or in 1Password (with the 1Password CLI). Follow the instructions provided to store your API key in the chosen safe location.

Follow the prompt and instruction to finish the setup process.

After the setup process is complete, you can run the following command to verify that everything is configured properly:

```bash
mcp-manus doctor
```

Once the `mcp-manus doctor` command confirms that everything is configured properly, you can install the necessary skills and register the MCP server by running the following command:

```bash
mcp-manus install
```

This command supports registering the MCP server as `manus` in Claude Code and Codex, and it installs the `manus-delegate` skill for both platforms. Make sure to restart your sessions afterwards to apply the changes. For other agent harnesses or platforms, you may need to manually configure the MCP server and install the necessary skills.

Now that the MCP server is installed and the necessary skills are set up, you are ready to start using the agent with Manus. To use the full capabilities of Manus, it is recommended to install [Manus Studio](https://manus.im/studio) on your computer and set up permissions for its Computer Use, Browser Use, and more.

You can try the following prompts in your favorite agent harness to interact with Manus:

```markdown
Check if the Manus MCP server is setup properly, by asking Manus to start the Calculator app on my computer via its Computer Use tool.
```

## What the agent can do

| Tool             | Purpose                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| `manus_delegate` | Start a task and wait for the result                                    |
| `manus_wait`     | Wait for one or more running tasks                                      |
| `manus_get`      | Read a task's current status and result                                 |
| `manus_reply`    | Answer a question from Manus or send a follow-up                        |
| `manus_confirm`  | Approve or reject an action Manus is waiting on                         |
| `manus_stop`     | Stop a running task                                                     |
| `manus_delete`   | Remove a finished task from Manus; the local record stays               |
| `manus_download` | Fetch the files a task produced                                         |
| `manus_help`     | The usage guide and the live catalog of connectors, skills and profiles |

Tasks run either on your current machine (`target=local`: files in a working directory, desktop apps, the browser you are logged into) or in the Manus cloud sandbox (`target=sandbox`: keeps running when this Mac sleeps, files come back as downloads).

Every task costs Manus credits. The `manus-delegate` skill teaches the agent when to delegate, how to brief Manus.

When Manus asks a question, your agent can respond on your behalf or forward it to you for an answer when necessary.

Under the hood, `mcp-manus` is powered by the v2 version of the Manus API, check its documentation at [Manus Open API v2](https://open.manus.im/docs/v2/introduction).

## Files and configuration

Everything lives under `~/Manus MCP/` (change it with `MANUS_MCP_ROOT` environment variable). Each task gets a folder under `Tasks/<year-month>/` with its report, complete result (`result.json`), transcript and downloaded files. The tools return a short digest of each task and point at that `result.json`. The configuration is `.bridge/config.json`; the API key is never written there.

| Setting                                        | Default                    | Meaning                                                                                                                                                                 |
| ---------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaults.target`                              | `local`                    | Where tasks run unless the call says otherwise                                                                                                                          |
| `defaults.agent_profile`, `defaults.effort`    | `standard`, none           | Manus profile and, for `max`, the effort                                                                                                                                |
| `defaults.wait_seconds`                        | `600`                      | How long a call waits before returning a running task                                                                                                                   |
| `defaults.locale`, `defaults.share_visibility` | account setting, `private` | Output language and task visibility                                                                                                                                     |
| `defaults.attachments`                         | `[]`                       | Absolute paths attached to every delegation, such as a rules file. `MANUS.md` and `AGENTS.md` in the working directory or its repository root are attached on their own |
| `limits.auto_download_max_mb`                  | `100`                      | Per-task budget for automatic downloads of sandbox files                                                                                                                |
| `limits.max_return_chars`                      | `10000`                    | Size cap of a tool result; the full report is on disk                                                                                                                   |

| Environment variable | Effect                                                                      |
| -------------------- | --------------------------------------------------------------------------- |
| `MANUS_MCP_ROOT`     | Root directory instead of `~/Manus MCP`                                     |
| `MANUS_API_KEY`      | Use this key instead of the configured source (macOS keychain or 1Password) |
| `MANUS_DEVICE_ID`    | Override the configured Manus Studio current device                         |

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

The `mcp-manus` project is released under the [MIT](LICENSE) license.

----

**mcp-manus** © [Sukka](https://github.com/SukkaW), Released under the [MIT](./LICENSE) License.
Authored and maintained by Sukka with help from contributors ([list](https://github.com/SukkaW/mcp-manus/graphs/contributors)).

> [Personal Website](https://skk.moe) · [Blog](https://blog.skk.moe) · GitHub [@SukkaW](https://github.com/SukkaW) · Telegram Channel [@SukkaChannel](https://t.me/SukkaChannel) · Mastodon [@sukka@acg.mn](https://acg.mn/@sukka) · Twitter [@isukkaw](https://twitter.com/isukkaw) · BlueSky [@skk.moe](https://bsky.app/profile/skk.moe)

<p align="center">
  <a href="https://github.com/sponsors/SukkaW/">
    <img src="https://sponsor.cdn.skk.moe/sponsors.svg"/>
  </a>
</p>
