---
'@mastra/mysql': patch
'@mastra/mongodb': patch
'@mastra/mssql': patch
---

Fixed concurrent `updateThread({ metadata })` calls from different processes dropping each other's metadata keys. MySQL and MSSQL now read and write the thread in one transaction under a row lock; MongoDB merges the metadata on the server in a single update.
