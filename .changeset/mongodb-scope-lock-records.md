---
'@mastra/mongodb': patch
---

Knowledge scope placement in MongoDB no longer leaves lock documents behind. A transactional placement still takes the `scope-lock:<address>` record so placements of the same scope serialize, but the record is deleted inside the same transaction instead of staying in the state collection until `clearAll()`.
