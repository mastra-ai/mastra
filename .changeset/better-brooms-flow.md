---
'@mastra/core': patch
---

**Saved agent runs no longer contain the browser's CDP URL.** For a CLI browser provider, the agent tells the model the CDP WebSocket URL its commands connect to. A hosted browser's URL carries its API key, and runs saved it in plain text with their request context and system messages, for example while waiting for a tool call approval. The model still gets the URL with each request, but saved runs leave it out.
