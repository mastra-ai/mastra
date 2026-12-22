---
'@mastra/core': minor
---

Stream progress from Knowledge actions. An action's context now includes `writer.custom()` when the caller has a stream, and `caller.toolCallId` to link chunks to the call. Access is rechecked before each chunk, and losing access stops the action.
