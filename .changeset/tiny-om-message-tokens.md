---
'@mastra/memory': patch
---

Fixed observational memory throwing `observation.bufferTokens must be > 0, got 0` when `observation.messageTokens` is set to a very small value such as `2`. The default fractional `bufferTokens` now always resolves to at least 1 token and stays below `messageTokens`. With `messageTokens: 1` and async buffering enabled, the error now names `messageTokens`, gives the minimum of 2, and suggests `bufferTokens: false` for smaller values.
