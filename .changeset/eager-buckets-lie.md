---
'@mastra/core': minor
'@mastra/libsql': patch
'@mastra/pg': patch
---

Added host-only scope deletion with an explicit page count. Use knowledge.deleteScope({ scope, expectedPages, deletedBy }); nested scopes are preserved.
