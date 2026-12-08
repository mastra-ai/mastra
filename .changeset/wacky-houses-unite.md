---
'@mastra/observability': patch
'@mastra/core': patch
---

Fixed cost estimates for Anthropic fast mode. A model call that ran with `speed: "fast"` was recorded at the standard price, which is half of what Anthropic charges. Fast calls now get the fast-mode price, cache reads and cache writes included.
