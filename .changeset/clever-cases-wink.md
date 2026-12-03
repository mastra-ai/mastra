---
'@mastra/code-sdk': patch
---

Fixed Factory turns ending with "Observational memory observation run failed" when the account behind the session's first model fails, for example when it runs out of credit. With memory models on Auto, observational memory now falls back the way the session does: it tries the low-cost model of each remaining pack model, in order. When every pack model maps to the same low-cost model, memory keeps that single model, as before.
