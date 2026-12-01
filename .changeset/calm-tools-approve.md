---
'@mastra/core': patch
---

Fixed AgentController tool approval defaults so ordinary tools run without pausing, while tools that declare `requireApproval` or whose `needsApprovalFn` returns `true` require approval. Explicit Session tool and category policies can still allow, require approval, or deny calls, and Session grants can allow matching calls.
