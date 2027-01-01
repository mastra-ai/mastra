---
'@mastra/pg': patch
'@mastra/mysql': patch
'@mastra/oracledb': patch
'@mastra/spanner': patch
'@mastra/upstash': patch
---

Fixed the key order of tool call arguments in saved workflow runs. Postgres, MySQL, Oracle and Spanner reorder object keys in their JSON types, and so does the Lua script that saves runs in Upstash. As a result, a run resumed after an approval or a restart loaded its tool calls with different argument order than the model wrote. The adapters now save the key order with each tool call and restore it when the run loads. No migration is needed, and runs saved by earlier versions still load.
