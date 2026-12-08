---
'mastra': patch
---

`mastra api factory intake-order get` no longer returns the evaluator fields, and `mastra api factory intake-order set` needs `boardKeys` and refuses `evaluator`, now that every Factory project files new items by its intake order.
