---
'@mastra/core': patch
---

Fixed `approveToolCall()` and `declineToolCall()` throwing `AGENT_RESUME_NO_SNAPSHOT_FOUND` on an `Agent` that isn't registered on a `Mastra` instance. The suspended run is now kept in the agent's in-memory store, so approval works without `new Mastra({ storage })`. Tools on such an agent still run without a Mastra.
