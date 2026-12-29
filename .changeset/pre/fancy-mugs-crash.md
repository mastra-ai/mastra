---
'@mastra/code-sdk': minor
---

Added an `agentEngine` option so a host can run the coding agent on the evented workflow engine, whatever `MASTRACODE_EXPERIMENTAL_AGENT` or the `experimentalAgent` setting say. On a pubsub that redelivers unacknowledged messages, a run whose process stops then continues in another process.

```typescript
const mount = await prepareAgentControllerMount({
  agentEngine: 'evented',
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL }),
});
const mastra = new Mastra(mount.mastraArgs);
await mount.finalize();
```
