---
"@mastra/libsql": patch
---

Opening Knowledge on an up-to-date LibSQL database no longer takes the writer lock. First-time setup and upgrades still run in write transactions.
