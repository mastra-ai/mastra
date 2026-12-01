---
'@mastra/core': patch
---

Fixed durable agent streams to invoke `onError` when their pubsub subscription fails, while preserving terminal replay outcomes and containing callback errors. Fixes #30558.
