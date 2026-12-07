---
'@mastra/factory': patch
---

Expose hosted Factory phase kickoff, outcome, adoption, and board run-state contracts. Writes against a revoked run binding now throw `FactoryRunBindingRevokedError`, exported so hosts can check for it with `instanceof`.
