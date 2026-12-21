---
'@mastra/react': patch
---

Fixed `useChat` adding a late `generate` reply to the wrong thread. If you switch `threadId` (or start a newer request) while a `generate` call or a generate tool approval is still in flight, the old reply is now dropped instead of being appended to the thread you switched to.
