---
'@mastra/pg': patch
---

Refuse incompatible Knowledge layouts before older Core versions can read or modify them, including when initialization is disabled. Fresh installs with older Core retain legacy link keys until an explicit migration.
