---
'@mastra/clickhouse': patch
---

Fixed `updateMessages` failing with "Too many form fields" when a batch contains many message IDs (around 1,500 or more). The lookup now sends all IDs as a single parameter, so large batches update the messages that still exist and skip the ones that don't.
