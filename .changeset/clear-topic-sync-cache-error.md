---
'@mastra/core': patch
---

Fixed `CachingPubSub.clearTopic()` leaving messages in the underlying transport, such as Redis Streams, when a custom cache throws synchronously during cleanup.
