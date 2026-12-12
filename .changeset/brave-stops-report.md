---
'@mastra/core': patch
---

Fixed `onError` not being called when an agent run fails outside a model call, for example when a `stopWhen` condition throws. The stream already ended with the error; now `onError` and `runHooks.onError` report it too.
