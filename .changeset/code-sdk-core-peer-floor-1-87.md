---
'@mastra/code-sdk': patch
---

Raised the @mastra/core peer floor to 1.87.0-alpha.13, the first core release that can have the `resumeLatestThread` session option and per-thread `isolatedMemory`. With an older core, `createMastraCode({ resumeLatestThread: false })` would still resume the latest thread, and `isolatedMemory` would not stay with its thread.
