---
'@mastra/memory': patch
---

Prepared `Memory` to create a conversation's thread without overwriting one that another request created at the same moment, keeping thread branch checks and working memory set from thread metadata. Nothing uses it yet, so memory behavior is unchanged.
