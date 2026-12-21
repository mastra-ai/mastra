---
'@mastra/core': patch
---

`run.start({ inputData })` is now typed with the workflow input schema's input type, so fields with `.default()` can be omitted.
