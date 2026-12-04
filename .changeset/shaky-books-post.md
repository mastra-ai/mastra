---
'@mastra/core': patch
---

Added a startup warning for evented agents whose pubsub reaches other processes while the server cache is the default `InMemoryServerCache`. In that setup, a step that runs on another process, such as a dedicated worker, publishes its stream events without an index. A client that resumes with `observe(runId, { offset })` then receives most of the run again, and the observe and abort routes only find a run on the process that started it.

Every process that can run an evented agent's steps now logs this once when it starts:

```
Evented agents aren't supported on several processes with this setup: the server cache is an InMemoryServerCache, which only this process reads. Set `cache` on Mastra to a server cache every process shares, such as RedisServerCache. See https://mastra.ai/docs/server/pubsub#evented-workflows-and-agents
```

Set the pubsub and the server cache together:

```ts
import { Mastra } from '@mastra/core';
import { RedisServerCache } from '@mastra/redis';
import { RedisStreamsPubSub } from '@mastra/redis-streams';
import { Redis } from 'ioredis';

export const mastra = new Mastra({
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL! }),
  cache: new RedisServerCache({ client: new Redis(process.env.REDIS_URL!) }),
});
```

When `pubsub` is a `CachingPubSub` you configured, evented steps use its cache, so the warning asks you to give that `CachingPubSub` a shared cache instead. Any cache other than `InMemoryServerCache` is treated as shared. Set `MASTRA_DISABLE_EVENTED_SETUP_WARNING=true` to disable the warning. It replaces the warning a worker logged the first time it published unnumbered events.
