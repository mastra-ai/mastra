---
'@mastra/mcp': patch
'@mastra/server': patch
---

Fixed MCP tool validation on Cloudflare Workers ([#14503](https://github.com/mastra-ai/mastra/issues/14503)). MCP tool calls failed with "Code generation from strings disallowed for this context" because input and structured output were validated with Ajv. On Workers, `MCPClient` and `MCPServer` now validate with the `@cfworker/json-schema` interpreter, so you no longer need to pass `jsonSchemaValidator` there. A validator you pass is still used instead.
