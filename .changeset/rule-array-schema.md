---
'@mastra/server': minor
'@mastra/client-js': minor
---

The rule schema accepts the `some` and `every` operators. Their value must be `{ operator: 'AND' | 'OR', conditions }`, where each condition is a plain rule: nested groups, `some`, `every` and extra keys are refused.
