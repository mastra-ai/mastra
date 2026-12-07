---
'@mastra/server': minor
'@mastra/client-js': minor
---

Added `GET /api/knowledge/:knowledgeKey/pages/:pageId/item-links` and `knowledge.itemLinks(pageId, { itemIds, limit })`. They read the links into and out of up to 20 items on one timeline page, with the readable pages and item titles at the other ends. A link shows only while the caller can read both ends.
