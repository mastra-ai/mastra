---
'@mastra/core': patch
---

Fixed `agent.stream()` failing silently when saving the reply to memory throws. A failed `saveMessages` (for example a lock timeout or dropped connection) now calls your `onError` callback once, and `result.error` holds the store error. Before, the run ended with empty text and neither `onFinish` nor `onError` was called.
