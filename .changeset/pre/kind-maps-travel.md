---
'@mastra/schema-compat': patch
'@mastra/core': patch
---

OpenAI strict mode now keeps the contents of a `z.record()` field in a tool's input. Strict mode cannot express an object with open keys, so the field used to be sent as an empty closed object and the tool always received `{}`. It is now sent as a list of `{ key, value }` entries and read back into the map before the arguments are validated against the original schema:

```ts
const labelTool = createTool({
  id: 'label',
  inputSchema: z.object({ tags: z.record(z.string(), z.string()) }),
  strict: true,
  // The model sends tags as [{ key: 'color', value: 'red' }]; execute receives { color: 'red' }
  execute: async ({ tags }) => tags,
});
```

This applies to strict tools, Groq, AI SDK v4 OpenAI models with structured outputs, and tools in an AI SDK v5 OpenAI or Azure request that is strict for another reason. Key rules (`propertyNames` or a single `patternProperties` pattern) apply to `key`. A tool whose whole input is a map is sent as `{ entries: [...] }`. A key sent twice, or an entry that is not `{ key, value }`, is a validation error instead of one value silently winning. This holds for a whole-input map whose values can be anything too: the tool does not ask for approval or run, the call stays as the model sent it, and the model gets the error so it can retry. A background tool whose whole input is a map is sent as `{ _background, entries }`, so the `_background` option Mastra adds stays its own field; a map entry named `_background` is a validation error for such a tool. Any other object that mixes fixed keys with a map, or has more than one `patternProperties` pattern, throws `OpenAISchemaLimitError` when the tool is built instead of being sent closed. Strict conversion refuses a single key pattern that also permits unmatched keys. Without strict mode a map is sent as written and entry lists are not decoded. If an input matches both a strict map and a list, validation reports the ambiguity instead of guessing. A tool with `strict: false` is still sent as written, but when an AI SDK v5 OpenAI request is strict for another reason its map arrives as entries, so Mastra reads its arguments back the same way. If that tool's whole input is a map, the model wrapper that sent it as `{ entries }` rebuilds the map from the call.
