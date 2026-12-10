---
'mastracode': minor
---

Added a command to register HTTP MCP servers without opening the Mastra Code UI. It writes to your global MCP config and leaves existing entries intact.

```sh
mastracode mcp add --transport http mastra-knowledge 'https://platform.mastra.ai/v1/mcp?toolsets=knowledge'
```
