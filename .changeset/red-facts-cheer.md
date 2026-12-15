---
'@mastra/core': patch
---

Fixed resuming a suspended agent run on PostgreSQL with semantic recall enabled. The resumed run no longer fails with "JSON keys collide after PostgreSQL normalization", and messages the run already embedded are not embedded again after a resume. Fixes [#32485](https://github.com/mastra-ai/mastra/issues/32485).
