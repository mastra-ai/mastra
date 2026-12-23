# @mastra/valkey-streams

`ValkeyStreamsPubSub` implements Mastra's PubSub and lease-provider contracts with Valkey Streams through Valkey GLIDE. Use it for durable event delivery and distributed workflow coordination when your infrastructure is built on Valkey.

## Installation

```bash
npm install @mastra/valkey-streams
```

The usage example also sets a shared server cache, which needs the GLIDE version `@mastra/valkey` uses (another version's client types don't match):

```bash
npm install @mastra/valkey @valkey/valkey-glide@2.5.2
```

## Usage

Set a server cache that every process shares together with the pubsub: agent runs keep their numbered stream events and ownership record in it, so observing and resuming a run from an offset work through any process. Replicas of one deployment use the same `keyPrefix` values, and another deployment on the same Valkey needs its own on both the pubsub and the cache.

```typescript
import { Mastra } from '@mastra/core';
import { ValkeyServerCache } from '@mastra/valkey';
import { ValkeyStreamsPubSub } from '@mastra/valkey-streams';
import { GlideClient } from '@valkey/valkey-glide';

// One GLIDE configuration for the pubsub and the cache, so both reach the same Valkey.
// The top-level await below needs an ES module entry point, as in projects created with create-mastra.
const valkey = {
  addresses: [{ host: process.env.VALKEY_HOST ?? 'localhost', port: Number(process.env.VALKEY_PORT ?? 6379) }],
};

export const mastra = new Mastra({
  pubsub: new ValkeyStreamsPubSub({ valkeyOptions: valkey, keyPrefix: 'mastra:my-app' }),
  cache: new ValkeyServerCache(
    { client: await GlideClient.createClient(valkey) },
    { keyPrefix: 'mastra:my-app:cache:' },
  ),
});
```

Add `credentials` or `useTLS` to that configuration when the server needs them.

## Documentation

- [Reference: ValkeyStreamsPubSub](https://mastra.ai/reference/pubsub/valkey-streams)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/pubsub/valkey-streams/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
