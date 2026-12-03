---
'@mastra/core': patch
---

Reduced the size of stored durable agent runs. `workflowInput.toolsMetadata` now holds only each tool's `id`, `name`, `requireApproval` and `hasSuspendSchema`. Tool descriptions and input schemas were stored and reloaded on every step but never read, and with large tool sets they made up most of the run input. If you read `description` or `inputSchema` from `workflowInput.toolsMetadata`, including the value `prepare()` returns, get them from the agent's tools instead. Runs stored before this change still carry both fields.

Before:

```ts
const { workflowInput } = await agent.prepare('Hello');
const { description, inputSchema } = workflowInput.toolsMetadata.find(tool => tool.name === 'weather')!;
```

After:

```ts
const tools = await agent.listTools();
const { description, inputSchema } = tools.weather;
```

`listTools()` returns the schema the tool was defined with, not a JSON Schema copy.

`SerializableToolMetadata.inputSchema` is now optional, and `serializeToolsMetadata` returns the slim record. `serializeToolMetadata` still returns the description and input schema.
