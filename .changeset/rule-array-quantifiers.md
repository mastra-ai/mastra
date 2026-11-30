---
'@mastra/core': minor
'@mastra/editor': minor
'@mastra/server': minor
'@mastra/playground-ui': minor
---

Rules can now test the items of an array with two new operators, `some` and `every`. Their value holds the conditions each item is tested against, with fields inside the item (an empty field is the item itself):

```ts
// A pull request with a label named "bug"
{
  field: 'pull_request.labels',
  operator: 'some',
  value: { operator: 'AND', conditions: [{ field: 'name', operator: 'equals', value: 'bug' }] },
}

// No changed file under migrations/
{
  field: 'pull_request.changed_files',
  operator: 'every',
  value: { operator: 'AND', conditions: [{ field: '', operator: 'not_contains', value: 'migrations/' }] },
}
```

`some` passes when at least one item matches and `every` when all of them do; a missing field or one that is not an array fails both, and an empty array passes `every` but not `some`. In the RuleBuilder, an array field offers "any item where" and "every item where" and shows the item conditions below the rule, with a field picker for object items. Array fields no longer offer a dotted path into their items, which never matched.
