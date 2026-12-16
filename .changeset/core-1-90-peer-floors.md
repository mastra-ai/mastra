---
'@mastra/turso': patch
'@mastra/code-sdk': patch
---

Raised the `@mastra/core` peer dependency to `>=1.90.0-0`, which `@mastra/libsql` and `@mastra/pg` (used by these packages) require for reading workflow run status by storage version.
