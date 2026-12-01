---
'@mastra/core': patch
---

Fixed durable agent streams to call `onError` when a stream subscription fails. An error thrown by the callback is logged and does not replace the subscription error, and a stream that has already ended does not call `onError` again. When this happens while `recover()` is reattaching to a run, `recover()` now rejects with the subscription error without raising a second, uncaught error afterwards. Fixes #30558.
