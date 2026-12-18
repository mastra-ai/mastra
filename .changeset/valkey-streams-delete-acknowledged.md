---
'@mastra/valkey-streams': minor
---

Fixed the `workflows` stream filling Valkey with events that were already handled. Entries on `workflows` and `workflows-finish` are now deleted once every consumer group has acknowledged them, instead of staying until `maxStreamLength` (10,000 by default) trims them. The evented workflow engine publishes large events to these topics, so 10,000 handled events could hold several gigabytes.

Every other topic keeps acknowledged entries as before, so late subscribers can still replay them. Use the new `deleteAcknowledgedTopics` option to change which topics are cleaned up:

```ts
new ValkeyStreamsPubSub({
  url: process.env.VALKEY_URL,
  // Also delete handled entries on your own queue topic
  deleteAcknowledgedTopics: ['workflows', 'workflows-finish', 'jobs'],
  // Or keep acknowledged entries on every topic, as before
  // deleteAcknowledgedTopics: [],
});
```

This matches `@mastra/redis-streams`.
