---
'@mastra/playground-ui': patch
---

RuleBuilder uses single- and multi-select inputs for equality and membership rules on JSON Schema enums and booleans, preserving the selected values' types.

Pass an enum in the field schema to enable the picker, for example `{ type: 'string', enum: ['opened', 'closed'] }`.
