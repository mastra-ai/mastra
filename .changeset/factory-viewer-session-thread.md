---
'@mastra/factory': patch
---

A Factory viewer can no longer move a shared session onto another thread or start one by opening it. A viewer can still open a running session on the thread it's on, or a stopped one on its own stored thread (the one sharing its id), to watch it. Anything else answers `403 { "error": "read_only" }`. Members open sessions as before.
