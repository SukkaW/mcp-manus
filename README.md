# mcp-manus

Use Manus as a subagent from Claude Code and Codex. Delegate tasks over MCP, run them on your Mac or in the Manus cloud sandbox, and get the results back.

## Packages

| Package | Description |
| --- | --- |
| [`mcp-manus`](./packages/mcp-manus) | Local MCP server and CLI |
| [`manus-api`](./packages/manus-api) | Typed client for the Manus API v2 (internal, not published) |

## Development

Requires Node.js 24 and pnpm.

```bash
pnpm install
pnpm run build      # build packages consumed through dist (manus-api)
pnpm run typecheck  # tsc --build --noEmit in every package
pnpm run test       # mocha + earl, coverage with nyc
pnpm run lint       # eslint-config-sukka with typed linting
```
