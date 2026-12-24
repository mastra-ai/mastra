---
'@mastra/server': patch
---

Improved the thread abort and subscribe routes for durable agents whose `memory` is a function. The routes now pass the request context to that function, so they can find a run on another server.
