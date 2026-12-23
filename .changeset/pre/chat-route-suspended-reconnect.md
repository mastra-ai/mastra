---
'@mastra/ai-sdk': patch
---

Fixed `chatRoute({ resumable: true })` leaving `useChat()` stuck in a loading state after a refresh while a tool call waits for approval. The reconnect route now returns `204` for a suspended run, and a reconnected stream ends when the run suspends.
