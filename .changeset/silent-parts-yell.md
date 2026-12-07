---
'@mastra/observability': patch
'@mastra/core': patch
---

Fixed observability `sampling` config types so the documented string form, such as `sampling: { type: 'ratio', probability: 0.1 }`, type-checks. Using `SamplingStrategyType` enum members still works. Fixes [#32661](https://github.com/mastra-ai/mastra/issues/32661).
