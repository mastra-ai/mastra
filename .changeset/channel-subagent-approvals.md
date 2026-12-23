---
'@mastra/core': patch
---

Fixed channel approval cards for sub-agents. When a sub-agent asked for a second approval, a late or repeated click on its first card could approve the second tool. Each card now only answers the approval it was posted for.

Approval events passed to a custom `toolDisplay` function now include `delegatedToolCallId`, the sub-agent's own tool call.
