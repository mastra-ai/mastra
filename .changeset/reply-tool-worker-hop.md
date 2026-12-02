---
'@mastra/core': patch
---

`reply_in_thread` keeps working when a durable run's steps move between processes. Its live streamed posts no longer ride in the request context, and its processor state is plain data, so neither breaks when serialized.
