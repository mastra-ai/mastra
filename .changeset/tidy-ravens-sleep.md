---
'@mastra/temporal': patch
---

`.sleepUntil()` now accepts a named deadline activity whose id looks like a date (for example `jan1`). Before, the identifier was emitted as a bare string and the runtime parsed it as a literal deadline, so the activity was never invoked and the sleep ended immediately.
