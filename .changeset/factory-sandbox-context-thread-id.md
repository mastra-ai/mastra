---
'@mastra/core': patch
---

Added an optional `threadId` to `FactorySandboxContext`: the ID of the thread a Factory session runs on, the one shown in the session's URL. Sandbox providers can tag the sandbox with it so it can be found from the thread. The sandbox identity is still `sessionId`.
