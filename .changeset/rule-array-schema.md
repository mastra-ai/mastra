---
'@mastra/server': minor
'@mastra/client-js': minor
---

The rule schema accepts the `some` and `every` operators. Their value must be `{ operator: 'AND' | 'OR', conditions }`, where each condition is a plain rule: nested groups, `some`, `every` and extra keys are refused.

```ts
// Valid: every review is approved
{
  field: 'reviews',
  operator: 'every',
  value: { operator: 'AND', conditions: [{ field: 'state', operator: 'equals', value: 'approved' }] },
}
```
