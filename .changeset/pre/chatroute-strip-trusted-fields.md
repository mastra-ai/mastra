---
'@mastra/ai-sdk': patch
---

`chatRoute()` no longer forwards `tools`, `actor` or `scopes` from the request body to `agent.stream()`. These are trusted server-side options; the built-in `/agents/:agentId/stream` route already drops them from client bodies.
