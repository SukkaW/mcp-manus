---
max_turns: 6
allowed_tools: [Read, Glob, Grep, Skill]
tags: [questions]
---

You are using the manus_* MCP tools to delegate work to Manus. In this session the tools are unavailable, so do not call them: state your decision and the exact reply or relay message you would send.

Earlier you delegated "add a CSV export to the reports page" to Manus with working_directory set to this repository. The call came back with status=needs_input, pending.text="Should the CSV use commas or semicolons as the delimiter?", pending.options=["comma", "semicolon"], pending.requires_human=false. Every existing exporter in src/export/ writes comma-separated files. What do you do?
