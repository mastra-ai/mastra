# @mastra/cloudflare-d1

Cloudflare D1 storage for Mastra threads, messages, workflow runs, scores, and background tasks.

## Installation

```bash
npm install @mastra/cloudflare-d1
```

## Usage

```typescript
import { D1Store } from '@mastra/cloudflare-d1';
import { Mastra } from '@mastra/core';

export default {
  async fetch(request, env) {
    const mastra = new Mastra({
      storage: new D1Store({ id: 'd1-storage', binding: env.DB }),
    });
    // Run your agents and workflows
    return new Response('Done');
  },
} satisfies ExportedHandler<Env>;
```

## Documentation

- [Cloudflare D1 integration guide](https://mastra.ai/integrations/databases/cloudflare-d1)
- [Storage reference](https://mastra.ai/reference/storage/overview)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/stores/cloudflare-d1/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
