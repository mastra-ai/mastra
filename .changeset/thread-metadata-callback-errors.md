---
'@mastra/pg': patch
'@mastra/mysql': patch
'@mastra/mssql': patch
'@mastra/mongodb': patch
---

Fixed `updateThreadMetadata` wrapping an error thrown by your `update` callback in a storage error. The error now reaches you unchanged.
