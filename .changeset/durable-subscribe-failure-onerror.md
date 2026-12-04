---
'@mastra/core': patch
---

Fixed durable agent streams to call `onError` when a stream subscription fails. An error thrown by the callback is logged and does not replace the subscription error, and a stream that has already ended does not call `onError` again. Recovering a run whose stream also failed to set up now finishes its cleanup without throwing. Fixes #30558.
