---
'@mastra/factory': patch
---

Agent runs on a Factory with Platform credentials start faster. Factory now remembers the Mastra Alerts connection for a minute instead of asking the Platform on every run start, asks for each person's linked GitHub account once every few minutes, and loads every integration's tools at the same time. A failed GitHub lookup is no longer reported as an unlinked account.
