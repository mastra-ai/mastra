---
'mastracode': minor
'@mastra/code-sdk': minor
---

Added workspace trust for repository hooks, MCP servers and plugins. The interactive TUI asks before loading them and remembers your choice for each workspace. Run `/trust` to review or change trust without restarting. Headless runs and the SDK skip them by default. Use `--trust-workspace` or `trustWorkspace: true` to opt in. User-level configuration still loads.
