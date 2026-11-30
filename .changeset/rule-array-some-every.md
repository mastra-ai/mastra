---
'@mastra/core': minor
'@mastra/editor': minor
---

Rules can now test the items of an array with two new operators, `some` and `every`. Their value holds the conditions each item is tested against, with fields inside the item (an empty field is the item itself):

```ts
// A pull request with a label named "bug"
{
  field: 'pull_request.labels',
  operator: 'some',
  value: { operator: 'AND', conditions: [{ field: 'name', operator: 'equals', value: 'bug' }] },
}

// No changed file path containing "migrations/"
{
  field: 'pull_request.changed_files',
  operator: 'every',
  value: { operator: 'AND', conditions: [{ field: '', operator: 'not_contains', value: 'migrations/' }] },
}
```

`some` passes when at least one item matches and `every` when all of them do. A missing field or one that is not an array fails both, and an empty array passes `every` but not `some`. Item conditions are plain rules: a nested group, `some` or `every` inside them fails rather than throwing.
