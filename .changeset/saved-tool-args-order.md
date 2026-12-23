---
'@mastra/pg': patch
'@mastra/mysql': patch
---

Fixed the key order of tool call arguments in saved workflow runs. The JSON types in Postgres and MySQL reorder object keys, so a run resumed after an approval or a restart loaded its tool calls with different argument order than the model wrote. The adapters now save the key order with each tool call and restore it when the run loads. No migration is needed, and runs saved by earlier versions still load.
