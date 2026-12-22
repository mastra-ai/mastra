# @mastra/redis-streams

`RedisStreamsPubSub` implements Mastra's PubSub and lease-provider contracts with Redis Streams. Use it for durable event delivery, consumer-group coordination, and workflow leases across multiple processes or hosts.

## Installation

```bash
npm install @mastra/redis-streams
```

The usage example also sets a shared server cache, which needs:

```bash
npm install @mastra/redis ioredis
```

## Usage

Requires Redis 7.0 or later. Set a server cache that every process shares together with the pubsub: agent runs keep their numbered stream events and ownership record in it, so observing and resuming a run from an offset work through any process. Replicas of one deployment use the same `keyPrefix` values, and another deployment on the same Redis needs its own on both the pubsub and the cache.

```typescript
import { Mastra } from '@mastra/core';
import { RedisServerCache } from '@mastra/redis';
import { RedisStreamsPubSub } from '@mastra/redis-streams';
import { Redis } from 'ioredis';

// One URL for the pubsub and the cache, so both reach the same Redis.
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

export const mastra = new Mastra({
  pubsub: new RedisStreamsPubSub({ url: redisUrl, keyPrefix: 'mastra:my-app' }),
  cache: new RedisServerCache({ client: new Redis(redisUrl) }, { keyPrefix: 'mastra:my-app:cache:' }),
});
```

Every stream gets a sliding idle TTL, controlled by `streamIdleTtlMs` (default: 7 days). Every write refreshes it, so actively written topics never expire, while abandoned ones (a crashed run, or open-ended topics that never reach a `clearTopic` call) are reclaimed by Redis once they go idle. Reads do not refresh the TTL, so keep it above the longest expected gap between writes on a live topic, including the time a grouped consumer may need to replay a backlog. Setting `streamIdleTtlMs: 0` disables expiry; those streams then stay in Redis forever and its memory grows without bound.

### Redis Cluster

Pass `cluster` (forwarded to `createCluster()` from `redis`) instead of `url`/`redisOptions`:

```typescript
import { RedisStreamsPubSub } from '@mastra/redis-streams';

const pubsub = new RedisStreamsPubSub({
  cluster: { rootNodes: [{ url: 'redis://node-1:6379' }, { url: 'redis://node-2:6379' }] },
});
```

To build the client yourself (TLS, credential providers), pass an unconnected `client` from `redis` 6 instead; readers are created from it with `client.duplicate()` and the pubsub owns its lifecycle.

## Documentation

- [Reference: RedisStreamsPubSub](https://mastra.ai/reference/pubsub/redis-streams)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/pubsub/redis-streams/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
