---
'@mastra/core': patch
---

`abort()` in a step's `execute` now has the same return type as `suspend()` and `bail()`, so `return abort()` typechecks in steps with an `outputSchema`.
