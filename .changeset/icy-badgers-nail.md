---
'@mastra/core': patch
---

Fixed a TypeScript error when `runEvals` uses only per-turn `gates` or `scorers` inside `turns`, with no top-level `gates` or `scorers`. The multi-turn example in the docs now type-checks. Fixes #32660.
