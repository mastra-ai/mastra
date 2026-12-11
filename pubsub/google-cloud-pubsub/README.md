# @mastra/google-cloud-pubsub

`GoogleCloudPubSub` delivers Mastra events through Google Cloud Pub/Sub topics and subscriptions. Use it when multiple Mastra processes need durable, cross-host event delivery instead of the in-process event emitter.

## Installation

```bash
npm install @mastra/google-cloud-pubsub
```

The usage example also sets a shared server cache, which needs:

```bash
npm install @mastra/redis ioredis
```

## Usage

Authenticate with Application Default Credentials or set `GOOGLE_APPLICATION_CREDENTIALS` before starting Mastra. Google Cloud Pub/Sub has no matching server cache, so use any cache that every process shares: `RedisServerCache` from `@mastra/redis` as below, `ValkeyServerCache` from `@mastra/valkey`, or `ConvexServerCache` from `@mastra/convex`. Agent runs keep their numbered stream events and ownership record in it, so observing and resuming a run work through any process.

```typescript
import { Mastra } from '@mastra/core';
import { GoogleCloudPubSub } from '@mastra/google-cloud-pubsub';
import { RedisServerCache } from '@mastra/redis';
import { Redis } from 'ioredis';

export const mastra = new Mastra({
  // Without a project ID, the client reads it from Application Default Credentials.
  pubsub: new GoogleCloudPubSub({ projectId: process.env.GCP_PROJECT_ID }),
  cache: new RedisServerCache({ client: new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379') }),
});
```

## Documentation

- [Reference: GoogleCloudPubSub](https://mastra.ai/reference/pubsub/google-cloud-pubsub)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/pubsub/google-cloud-pubsub/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
