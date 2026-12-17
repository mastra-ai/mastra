---
'@mastra/core': patch
---

Fixed nested workflows with `publishNestedFinish: false` still publishing their finish event on the evented engine when the pubsub does not serialize events, such as the default in-process one. The option now behaves the same on every pubsub.
