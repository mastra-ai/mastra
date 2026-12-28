---
'@mastra/core': minor
---

Hosts can inspect or refresh a single Knowledge page, note or sequence item without embedding completed chunks again. `knowledge.reconcileSearchSource({ source: { kind: 'page', id }, isCurrent })` checks your async revision guard before publication. Check the revision again before recording completion. Retry the same reference after a pause. This experimental method does not replace a full backfill for a new index.
