---
'@mastra/factory': minor
---

Factory now always runs sessions and phase runs on the evented workflow engine. With a pubsub that redelivers unacknowledged messages, such as `RedisStreamsPubSub` from `@mastra/redis-streams`, a run whose process stops continues in another process instead of failing. On any other pubsub, including the in-process default, Factory logs a warning at startup.

A session whose run was waiting for a tool approval when you upgrade is continued at boot: Factory ends the run, which the evented agent can't resume, and wakes the session, which makes the tool call again for you to approve.

```typescript
new MastraFactory({ storage, pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL }) });
```
