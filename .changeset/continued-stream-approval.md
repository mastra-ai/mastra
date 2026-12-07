---
'@mastra/core': patch
---

Fixed thread subscribers missing the next tool approval prompt after approving a tool call on a durable agent. When the server builds a new agent for each request, the approved run keeps streaming on its original stream, and its next `tool-call-approval` was mistaken for a replay of the answered one and dropped. Subscribers now receive it, so UIs show the second approval card.
