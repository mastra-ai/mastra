---
'@mastra/libsql': patch
---

Fixed stalled remote trace responses blocking unrelated workflow creation after span writes commit. Remote observability writes now use their own ordered write queue, while local SQLite writes retain the existing serialization. See https://github.com/mastra-ai/mastra/issues/33978.
