# @mastra/clickhouse

ClickHouse storage for Mastra traces, logs, metrics, scores, and feedback.

> **Deprecated:** Storing memory and workflows in ClickHouse. Use `@mastra/pg` or `@mastra/libsql` for them. The [integration guide](https://mastra.ai/integrations/databases/clickhouse) lists the limits.

## Installation

```bash
npm install @mastra/clickhouse
```

The example also needs these packages:

```bash
npm install @mastra/observability @mastra/pg
```

## Usage

Store observability data in ClickHouse and everything else in PostgreSQL:

```typescript
import { ObservabilityStorageClickhouseVNext } from '@mastra/clickhouse';
import { Mastra } from '@mastra/core';
import { MastraCompositeStore } from '@mastra/core/storage';
import { MastraStorageExporter, Observability } from '@mastra/observability';
import { PostgresStore } from '@mastra/pg';

export const mastra = new Mastra({
  storage: new MastraCompositeStore({
    id: 'composite-storage',
    default: new PostgresStore({ id: 'pg', connectionString: process.env.DATABASE_URL! }),
    domains: {
      observability: new ObservabilityStorageClickhouseVNext({
        url: 'http://localhost:8123',
        username: 'default',
        password: 'password',
      }),
    },
  }),
  observability: new Observability({
    configs: { default: { serviceName: 'mastra', exporters: [new MastraStorageExporter()] } },
  }),
});
```

## Documentation

- [ClickHouse integration guide](https://mastra.ai/integrations/databases/clickhouse)
- [Storage reference](https://mastra.ai/reference/storage/overview)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/stores/clickhouse/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
