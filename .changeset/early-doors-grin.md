---
'@mastra/platform': patch
---

Fixed managed agents so `generate()` and `stream()` apply schema defaults and transforms once to the final structured output. Validation failures now respect the configured error strategy and preserve the original fallback value.
