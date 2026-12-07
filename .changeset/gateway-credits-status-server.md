---
'@mastra/server': minor
'@mastra/client-js': minor
---

`GET /api/agents/providers` now includes the Mastra Gateway's credits on the `mastra` provider (`credits: { outOfCredits, remainingUsd, byok }`), so clients can warn before a run fails for lack of credits.
