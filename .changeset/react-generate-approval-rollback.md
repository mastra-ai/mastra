---
'@mastra/react': patch
---

Fixed `approveToolCallGenerate`, `declineToolCallGenerate`, `approveNetworkToolCall` and `declineNetworkToolCall` in `useChat` leaving `isRunning` stuck on `true` and keeping the optimistic approved/declined status when the request fails. The chat now stops running, the approval buttons come back, and the error is rethrown so callers can handle it.
