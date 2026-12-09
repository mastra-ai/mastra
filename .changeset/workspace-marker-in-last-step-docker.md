---
'@mastra/docker': patch
---

Multi-repository templates no longer add a separate build step to mark the workspace setup as done. The last workspace setup command records it, and a template without workspace setup commands has no workspace step at all.
