---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Knowledge tree levels (`listKnowledgeTreeChildren`) and the page graph (`readKnowledgePageGraph`) now mark sequence pages with `sequence: { orderBy, itemCount }`, so a browsing UI can draw them differently and show how many items each holds. `itemCount` counts non-deleted items readable by the caller, including child-page items. Stamped items require at least one readable, non-deleted stamp scope; readers other than the host's `'all'` scope cannot read items whose stamp scopes are all deleted. Stores read this with the new `store.sequences.listSequenceSummaries({ pageIds, read })`, which replaces `listSequenceIds`. A store without it, or one that refuses it, leaves every page plain. A LibSQL or Postgres database provisioned before sequences, with init disabled, has no sequence tables; `getSequence` and `listSequenceSummaries` then report no sequences instead of failing, so page, tree and graph reads still work.
