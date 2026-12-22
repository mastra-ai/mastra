---
'@mastra/core': patch
---

`result.object` from `structuredOutput` is now typed with the schema's parsed output, so `.default()` fields are no longer optional.
