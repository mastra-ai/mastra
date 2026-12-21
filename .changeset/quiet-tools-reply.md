---
'@mastra/core': patch
---

Knowledge page tools now throw `MastraError` with stable `KNOWLEDGE_` IDs for missing pages, notes and sections, undeclared scopes, section offsets, non-sequence targets, incompatible read options, activity bounds and invalid cursors. Use `error.id` (`code` in JSON) instead of matching message text. Invalid scope declarations have a separate `KNOWLEDGE_INVALID_DECLARATION` ID.
