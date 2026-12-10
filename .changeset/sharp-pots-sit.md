---
'@mastra/playground-ui': patch
'@mastra/client-js': patch
'@mastra/server': patch
'@mastra/mongodb': patch
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/mysql': patch
'@mastra/pg': patch
---

Added transaction-backed expected-parent checks during Knowledge scope placement. Placements requiring these checks need a replica set or another transaction-capable deployment; other placements remain supported without transactions.
