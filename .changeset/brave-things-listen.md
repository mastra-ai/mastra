---
'@mastra/core': patch
---

Fixed a per-call `system` message being dropped on durable and evented agents when `prepareStep` replaces the system prompt. It is now kept, as on regular agents.
