---
'@mastra/core': patch
'@mastra/agent-builder': patch
'@mastra/platform': patch
---

Fixed TypeScript inference for `structuredOutput` in agent calls and workflow agent steps ([#32981](https://github.com/mastra-ai/mastra/issues/32981)). Fields with defaults are now required in the result, and transformed fields use their parsed types. Partial `object` chunks and `objectStream` use the schema's input type because they arrive before parsing. For schemas with transforms, replace explicit `MastraModelOutput<Parsed>` annotations with `MastraModelOutput<Parsed, Input>` or let TypeScript infer the stream type. `fallbackValue` must now match the schema's parsed output type. For example, if your schema includes `items: z.array(z.string()).default([])`, use `fallbackValue: { items: [] }` instead of `fallbackValue: {}`.

```ts
const schema = z.object({ tags: z.array(z.string()).default([]) });
const result = await agent.generate('Categorize the article', { structuredOutput: { schema } });
const tags: string[] = result.object.tags; // Previously inferred as string[] | undefined
```
