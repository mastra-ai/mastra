---
'@mastra/mysql': patch
'@mastra/mongodb': patch
'@mastra/mssql': patch
---

Fixed concurrent `updateThread({ metadata })` calls from different processes dropping each other's metadata keys. MySQL and MSSQL now read and write the thread in one transaction under a row lock; MongoDB merges the metadata on the server in a single update.

`updateThreadMetadata` is now atomic across processes in all three stores too, so concurrent updates to nested metadata, such as thread state signals, no longer overwrite each other.
