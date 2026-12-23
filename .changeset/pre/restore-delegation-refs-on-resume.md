---
'@mastra/core': patch
---

Fixed subagent result references (`delegation.enableResultReferences`) breaking after a durable agent suspends and resumes. A delegation could no longer reuse an earlier result through `contextFromRefs`, and new results could get an ID that was already issued, such as a second `helperAgent-1`. References are now restored from earlier subagent results in the conversation, and new IDs continue after the highest existing one.
