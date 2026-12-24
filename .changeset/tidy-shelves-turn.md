---
'@mastra/core': minor
---

Added the experimental `knowledge.movePagesToRevision()`. After you give a property schema a new `revision`, it moves existing pages to it in batches. It can convert their values, and `dryRun` shows the result without writing.

```ts
let cursor;
do {
  const result = await knowledge.movePagesToRevision({
    schema: 'tickets',
    revision: 'v2',
    cursor,
    convert: ({ properties }) => ({ ...properties, cost: Number(properties?.cost) * 100 }),
  });
  cursor = result.cursor;
} while (cursor);
```

Pages whose values don't fit the new definition stay on their earlier revision, stay editable, and are listed in `unfit`. Update every process that writes pages before you start.
