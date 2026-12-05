---
'@mastra/code-sdk': patch
---

`RemoteSession.abort()` now returns a promise that resolves once the Factory has stopped the run, matching `Session.abort()`. It never rejects; a failed abort is still reported as an error event. This fixes the `mastracode` typecheck error where a Factory session could not be passed to the TUI.
