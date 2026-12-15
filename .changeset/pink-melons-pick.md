---
'@mastra/core': patch
---

Fixed evented workflows keeping a state key removed with `updateState({ key: undefined })`. `getState()` in the same step, parallel branch merges, and restarts now drop the key, matching the default engine. Fixes [#33047](https://github.com/mastra-ai/mastra/issues/33047).
