---
'@mastra/clickhouse': patch
---

Fixed `listMessages` returning the wrong messages for `include` when several messages were saved in the same millisecond. Semantic recall could leave out the message it had matched.

Also fixed `listMessages` failing with "Too many form fields" when given hundreds of `include` entries or more than about a thousand thread ids.
