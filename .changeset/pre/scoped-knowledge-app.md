---
'@mastra/platform': minor
---

Use an app token to run `PlatformKnowledge` with an agent’s current grants on a compatible service. Pass it instead of `accessToken`. Raw storage and importer administration are unavailable in this mode.

```ts
const knowledge = new PlatformKnowledge({ instanceId, appToken: process.env.KNOWLEDGE_APP_TOKEN });
await knowledge.searchPages({ query: 'maritime', read: 'all' });
```

Set `pinnedContext: true` to deliver pins the app token can read to agents with Memory. Delivery defaults to off and does not add a pin-write tool.

The server limits reads to the agent’s grants even when `read` is `'all'`. Use `knowledge.writeSequenceItems` or `knowledge.sequences.upsertItems` for guarded sequence writes.

Pass concrete addresses in `scopes` with `appToken` to narrow a run. Omit `scopes` for all current grants or pass `[]` for none. The service rejects the whole selection if any scope is outside those grants.
