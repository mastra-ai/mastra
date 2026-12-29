---
"@mastra/react": patch
---

Fixed two problems in `useChat` when a chat is opened again while its reply is still under way:

- A reply that waits for a tool approval no longer shows twice when the thread's history loads before its live stream.
- A reply with several steps keeps its first steps when the live stream starts before the thread's history has loaded.
