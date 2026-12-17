---
'@mastra/factory': minor
'@mastra/code-sdk': patch
---

Factory now always runs sessions and phase runs on the evented workflow engine. With a pubsub that redelivers unacknowledged messages, such as `RedisStreamsPubSub` from `@mastra/redis-streams`, a run whose process stops continues in another process instead of failing. On any other pubsub, including the in-process default, Factory logs a warning at startup.

```typescript
new MastraFactory({ storage, pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL }) });
```
