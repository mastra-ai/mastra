---
'@mastra/server': patch
'@mastra/client-js': patch
---

The Knowledge change stream now accepts sequence item events. When an agent or host adds, edits or removes an item, `GET /knowledge/:knowledgeKey/events` sends `{ kind: 'item', op, pageId }`, where `pageId` is the sequence page. `KnowledgeChangeNotice.kind` in `@mastra/client-js` now includes `'item'`.
