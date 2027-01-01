---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/mssql': patch
---

Fixed `updateThreadResourceId` returning a slightly different `updatedAt` than the one it stored.
