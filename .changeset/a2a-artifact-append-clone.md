---
'@mastra/server': patch
---

Avoid redundant artifact serialization during A2A streaming appends. Each append already deep-clones the task, so the artifact and its parts are reused directly instead of being serialized and parsed again on every chunk.

Fixes #31900.
