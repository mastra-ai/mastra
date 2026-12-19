---
'@mastra/core': patch
---

Fixed `structuredOutput` result types: `result.object` from `agent.generate()` / `agent.stream()` (and agent workflow steps) is now typed with the schema's output type. Fields with `.default()` are no longer optional and `.transform()` fields get their transformed type.

```ts
const schema = z.object({ tags: z.array(z.string()).default([]) });
const result = await agent.generate('hi', { structuredOutput: { schema } });
result.object.tags; // string[] (was string[] | undefined)
```
