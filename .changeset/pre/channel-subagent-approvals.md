---
'@mastra/core': patch
---

Fixed channel approval cards for sub-agents. When a sub-agent asked for a second approval, a late or repeated click on an earlier card could approve the second tool. The default cards now ignore a click once the sub-agent is waiting on a different approval.

Cards built by a custom `toolDisplay` function are not checked this way. Their approval events now include `delegatedToolCallId`, the sub-agent's own tool call, so you can tell the approvals apart.
