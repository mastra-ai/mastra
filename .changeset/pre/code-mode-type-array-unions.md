---
'@mastra/core': patch
---

Fixed Code Mode tool declarations dropping members of a JSON Schema `type` array. `{ type: ['string', 'null'] }` now declares `string | null` instead of `string`, and nullable objects and arrays keep their `| null`.
