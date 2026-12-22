---
'@mastra/pg': patch
---

Refuse incompatible Knowledge layouts before older Core versions can read or modify them, including when initialization is disabled. With a compatible Core, normal initialization upgrades legacy link indexes in the background by default. After activation, older Core clients cannot access Knowledge. For rolling upgrades, set `autoMigrateKnowledgeLinkIndexes: false` on each upgraded store before initialization. Keep it set until you drain all older clients.
