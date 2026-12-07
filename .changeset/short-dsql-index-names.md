---
'@mastra/dsql': patch
---

Fixed missing default indexes when `schemaName` is longer than 17 characters. Index names over 63 characters are now shortened to a unique name that fits, so every default index is created. Names that already fit are unchanged. Fixes #32650.
