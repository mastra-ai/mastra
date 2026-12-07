---
'@mastra/pg': patch
---

Avoid repeated prefix plans for no-op sequence item removals with writers PostgreSQL cannot store. Missing items, existing tombstones and repeated removals now use one final plan while preserving refusal order and deferred writes.
