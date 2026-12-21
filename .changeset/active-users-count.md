---
'@mastra/core': minor
'@mastra/client-js': patch
---

Added `userId`, `organizationId`, and `sessionId` to the columns supported by `count_distinct` in metric queries, so you can count active users, organizations, and sessions directly instead of fetching one breakdown row per value. See [#33653](https://github.com/mastra-ai/mastra/issues/33653).

```ts
const activeUsers = await storage.getMetricAggregate({
  name: ['mastra_agent_duration_ms'],
  aggregation: 'count_distinct',
  distinctColumn: 'userId',
  filters: { organizationId: 'org-1' },
});
```
