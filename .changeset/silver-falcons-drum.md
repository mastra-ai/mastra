---
'@mastra/libsql': patch
---

Fixed parameter binding for libSQL vector filters. Operators that take a single value, such as `$gt` and `$size`, now throw an error when given an array.
