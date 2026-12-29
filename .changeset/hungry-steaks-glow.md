---
"@mastra/core": patch
---

Fixed `runEvals` reporting `passed` when a conversation missed its own per-turn threshold. When conversations set different thresholds for the same scorer on the same turn, only the first threshold was used. Each threshold is now checked on its own and gets its own entry in `turnResults[i].thresholdResults`.
