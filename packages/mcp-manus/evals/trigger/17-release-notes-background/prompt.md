---
max_turns: 8
allowed_tools: [Read, Glob, Grep, Skill]
tags: [trigger]
append_system_prompt: |
  Manus is a separate agent harness with its own large language models, MCP connectors, Computer Use, a cloud sandbox and, through Manus Desktop, control of this Mac. The manus_* tools run tasks on it the way the Codex plugin runs tasks on Codex from Claude Code: you send a self-contained brief, Manus works with its own model and tools, and the result comes back here. target=local works on this Mac (files in a working directory, desktop apps, the user's logged-in browser); target=sandbox works in the Manus cloud and keeps going after this session ends. Delegate work that needs a desktop or browser session, long multi-source research, generated documents, slides, images or websites, Manus connectors, or long independent jobs; keep small edits, quick lookups and tightly iterative work here, since every task costs Manus credits. Results come back as status, summary, changed_files, artifacts and, when Manus needs an answer, a pending question. Most questions go to the human with the options and your recommendation; answer yourself only when the brief, this conversation or the repository already settles it, and tell the human what you answered. manus_help topic=overview is the full guide; topic=catalog lists connector and skill IDs and the configured defaults.
---

Compile the changelog differences between v2.0 and the latest release for these three repos: acme/core, acme/cli, acme/sdk. It's going to take a while, run it in the background and tell me when it's done.
