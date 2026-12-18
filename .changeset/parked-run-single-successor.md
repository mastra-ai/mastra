---
'@mastra/core': patch
---

Fixed `approveToolCall()` failing with `AgentThreadLeaseConflictError` when several `stream()` calls were waiting on the same thread and the running call suspended for tool approval. The waiting calls now take over the suspended run's thread one at a time, so the call that takes over holds the thread lease and its own approval succeeds.

Fixes #31494.
