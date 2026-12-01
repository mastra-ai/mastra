---
'@mastra/mcp': patch
---

Fixed MCP tool validation on Cloudflare Workers ([#14503](https://github.com/mastra-ai/mastra/issues/14503)). MCP tool calls failed with "Code generation from strings disallowed for this context" because input and structured output were validated with Ajv. When Ajv can't compile, `MCPClient` now falls back to the MCP SDK's `CfWorkerJsonSchemaValidator`, so you no longer need to pass `jsonSchemaValidator` on Workers. A validator you pass is still used instead.
