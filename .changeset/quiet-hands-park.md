---
'@mastra/core': patch
---

Fixed the next message hanging after a server shuts down while a durable agent run is waiting for tool approval. The shutting-down server now releases the thread right away, so a replacement server answers the next message instead of sending it to the stopped run.
