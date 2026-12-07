---
'@mastra/pg': patch
---

Reuse stored position-holder and tail reads while replanning sequence item batches with encoding refusals. This keeps append and explicit-position batches from repeating the same placement queries under the sequence lock. Refusal order and placement decisions are unchanged.
