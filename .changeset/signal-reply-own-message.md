---
'@mastra/core': patch
---

Fixed the agent's reply landing in the wrong place when a signal (such as a processor reminder) arrives while a tool is running. The reply was saved into the earlier message that holds the tool call, so on the next turn the history read: tool call, tool result, reply, then the reminder it answered. The reply is now saved as its own message after the signal.

Fixes #27458.
