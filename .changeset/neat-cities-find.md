---
'@mastra/core': patch
---

Fixed a TypeScript error when the observability `sampling.type` is a string such as `'ratio'`, as shown in the docs. Both the string and the `SamplingStrategyType` enum now type-check. Fixes #32661.
