---
'@mastra/memory': patch
---

Fix observational memory so `failurePolicy: 'continue'` keeps an agent turn running with prior memory context after observation or storage failures, except a failed write of OM's own seal, which fails the turn so a later reflection cannot reinterpret an unsealed response. Final-message save failures still return an error.
