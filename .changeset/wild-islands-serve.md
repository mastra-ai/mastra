---
'@mastra/mcp-apps-components': patch
---

Observability widget charts now show why the server refused a read, instead of offering a retry that fails the same way. Your `queryObservability` tool can report a refusal:

```ts
outputSchema: z.object({ data: z.unknown(), refused: z.string().optional() }),
execute: async () => ({ data: null, refused: 'The query is too large' }),
```
