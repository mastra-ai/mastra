---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Knowledge tree levels (`listKnowledgeTreeChildren`) and the page graph (`readKnowledgePageGraph`) now mark sequence pages with `sequence: { orderBy, itemCount }`, so a browsing UI can draw them differently and show how many items each holds. `itemCount` counts items not deleted, child-page and nested items included. Stores read this with the new `store.sequences.listSequenceSummaries({ pageIds })`, which replaces `listSequenceIds`. A store without it, or one that refuses it, leaves every page plain. A LibSQL or Postgres database provisioned before sequences, with init disabled, has no sequence tables; `getSequence` and `listSequenceSummaries` then report no sequences instead of failing, so page, tree and graph reads still work.
