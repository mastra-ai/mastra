---
'@mastra/pg': patch
---

Reduced repeated database reads when a sequence item batch reports many encoding refusals. Replanning now reuses item reads within the locked transaction while preserving refusal order and dependent-item checks.
