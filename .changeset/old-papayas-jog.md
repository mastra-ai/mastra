---
'@mastra/core': patch
---

Fixed durable agent runs losing `onFinish`, thread title generation, and run cleanup when `cleanup()` is called on a `resume()` result before the resumed run finishes. Cleanup now waits for the run to settle, the same way it does for `stream()`.
