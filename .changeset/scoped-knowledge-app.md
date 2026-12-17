---
'@mastra/platform': minor
---

Use an app token to run `PlatformKnowledge` with an agent’s current grants on a compatible service. Pass it instead of `accessToken`. Raw storage and importer administration are unavailable in this mode.

```ts
const knowledge = new PlatformKnowledge({ instanceId, appToken: process.env.KNOWLEDGE_APP_TOKEN });
await knowledge.searchPages({ query: 'maritime', read: 'all' });
```

The server limits reads to the agent’s grants even when `read` is `'all'`. Use `knowledge.writeSequenceItems` or `knowledge.sequences.upsertItems` for guarded sequence writes.
