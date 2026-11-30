---
'@mastra/mcp': minor
---

Added argument completion for MCP prompts and resource templates. Clients can now ask a server to suggest values while a user fills in a prompt argument or a template variable.

**Serve completions**

Add a `complete` callback to `prompts` or `resources`. It receives what the user has typed so far and the arguments they already chose. The server only accepts requests for prompts and templates the caller can list, and sends at most 100 values. Clients can reference a template by its `uriTemplate` or by a concrete URI that matches it; the callback always receives the `uriTemplate`.

```ts
const server = new MCPServer({
  id: 'review-server',
  name: 'Review Server',
  version: '1.0.0',
  tools: {},
  prompts: {
    listPrompts: async () => [{ name: 'code-review', arguments: [{ name: 'language' }] }],
    complete: async ({ argument }) => ({
      values: ['python', 'typescript'].filter(value => value.startsWith(argument.value)),
    }),
  },
});
```

**Request completions**

```ts
const { values } = await mcp.prompts.complete({
  serverName: 'reviewServer',
  name: 'code-review',
  argument: { name: 'language', value: 'py' },
});

const { values: cities } = await mcp.resources.complete({
  serverName: 'weatherServer',
  uri: 'weather://{city}',
  argument: { name: 'city', value: 'Par' },
});
```
