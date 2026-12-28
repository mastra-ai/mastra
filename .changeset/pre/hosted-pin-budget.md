---
'@mastra/platform': minor
'@mastra/core': minor
---

Use the hosted Knowledge pin budget for project-token apps. Upgrading raises the default from 500 to 2,000 tokens across all pinned pages. Changes apply on the next run after the scope cache refreshes (up to about 30 seconds). Local stores and older services still default to 500.

To keep the previous budget, set `pinnedContext: { maxTokens: 500 }` on `PlatformKnowledge`. An explicit token budget takes precedence over the hosted setting.
