---
'@mastra/core': patch
---

Fixed type errors when returning `abort()` from a step with an `outputSchema`. `abort()` now has the same return type as `suspend()` and `bail()`.
