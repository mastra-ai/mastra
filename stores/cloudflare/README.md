# @mastra/cloudflare

Cloudflare storage for Mastra. It stores threads, messages, workflow runs, and scores in Durable Objects or in Workers KV.

> **Deprecated:** Workers KV storage (`CloudflareKVStorage`). Use [`CloudflareDOStorage`](https://mastra.ai/integrations/databases/cloudflare-durable-objects), `@mastra/cloudflare-d1`, `@mastra/pg`, or `@mastra/libsql`. For evented workflows and agents, use storage that supports them, such as `@mastra/pg`. The [integration guide](https://mastra.ai/integrations/databases/cloudflare-kv) lists the limits.

## Installation

```bash
npm install @mastra/cloudflare
```

## Usage

```typescript
import { DurableObject } from 'cloudflare:workers';
import { CloudflareDOStorage } from '@mastra/cloudflare/do';
import { Mastra } from '@mastra/core';

export class MastraObject extends DurableObject<Env> {
  private mastra: Mastra;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.mastra = new Mastra({
      storage: new CloudflareDOStorage({ storage: ctx.storage }),
    });
  }
}
```

The Durable Object needs SQLite storage, so list its class under `new_sqlite_classes` in your Wrangler configuration. Create your agents in the constructor too: objects can share an isolate, and an agent shared by two objects uses the storage of only one of them.

## Documentation

- [Cloudflare Durable Objects integration guide](https://mastra.ai/integrations/databases/cloudflare-durable-objects)
- [Cloudflare KV integration guide](https://mastra.ai/integrations/databases/cloudflare-kv)
- [Storage reference](https://mastra.ai/reference/storage/overview)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/stores/cloudflare/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
