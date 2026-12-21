---
'@mastra/core': patch
---

Fixed `run.start({ inputData })` types so callers can omit fields that have a `.default()`. `getInitData()` and steps still see the parsed input, with defaults applied.
