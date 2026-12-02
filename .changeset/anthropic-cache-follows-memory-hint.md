---
'@mastra/code-sdk': patch
---

The Anthropic cache mark on memory's last observation chunk now follows the chunk observational memory names with `providerOptions.mastra.cacheBoundary`. Without that flag, from an older `@mastra/memory`, the last chunk is found by its text as before. A request still carries at most four cache marks.
