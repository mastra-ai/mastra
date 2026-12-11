---
'@mastra/core': patch
'@mastra/platform-workspace': patch
'@mastra/factory': patch
---

Factory session sandboxes are now tagged with the session's thread ID, the ID shown in the session's URL, so you can find a session's sandbox from its URL. `FactorySandboxContext` has a new optional `threadId`, and `PlatformFactorySandbox` sends it when it creates the sandbox.
