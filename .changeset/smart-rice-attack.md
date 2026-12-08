---
'@mastra/core': patch
---

Fixed evented agents that fall back to the default engine (for example on storage without atomic concurrent updates) showing a tool suspension or approval request before it was saved. Readers now see the suspension only once the run can be resumed, matching durable agents, and `closeOnSuspend` streams close at that point.
