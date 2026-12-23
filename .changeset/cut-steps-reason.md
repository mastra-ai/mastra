---
'@mastra/core': patch
---

Fixed `onAbort` from an agent's `defaultOptions` on durable agents reporting an empty `reasoning` list for a step aborted mid-stream, even though its `reasoningText` was set. The aborted step now has its reasoning entries and sources.
