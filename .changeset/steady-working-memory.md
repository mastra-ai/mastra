---
'@mastra/memory': patch
---

Fixed concurrent observations overwriting another chat's working memory for the same user. JSON updates merge changed fields, and Markdown extraction retries against the latest text. Stores without atomic working memory merges protect concurrent updates only within one process. Arrays still replace the whole list, so concurrent appends to the same list can lose an item.
