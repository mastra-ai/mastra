---
'@mastra/server': patch
'@mastra/slack': patch
'@mastra/core': patch
---

Added `listInstallationsFromStorage()` to the channel provider contract, so a provider can answer an installations listing straight from storage without building its runtime (no adapter restore, agent construction or drift checks).
