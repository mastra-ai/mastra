---
'@mastra/code-sdk': patch
---

`RemoteSession.abort()` now returns a promise, matching `Session.abort()`. It resolves once the Factory's abort request settles; the Factory waits for a bounded abort settlement, not for the run to go idle. It never rejects: a failed abort is reported as an error event, and a subscriber that throws no longer breaks that or stops later subscribers. This fixes the `mastracode` typecheck error where a Factory session could not be passed to the TUI.
