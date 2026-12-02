---
'@mastra/core': patch
---

Fixed `approveToolCall()` failing with `AgentThreadLeaseConflictError` when several `stream()` calls were waiting on the same thread and the running call suspended for tool approval. The waiting calls now take over the thread one at a time, so the newest run always holds the thread lease and can be approved.

Fixes #31494.
