# @mastra/pg

PostgreSQL implementation for Mastra, providing both vector similarity search (using pgvector) and general storage capabilities with connection pooling and transaction support.

## Installation

```bash
npm install @mastra/pg
```

## Usage

### Vector Store

#### Basic Configuration

PgVector supports multiple connection methods:

**1. Connection String (Recommended)**

```typescript
import { PgVector } from '@mastra/pg';

const vectorStore = new PgVector({
  connectionString: 'postgresql://user:pass@localhost:5432/db',
});
```

### Knowledge schema compatibility

With older Core versions, PostgreSQL provisions legacy link keys and keeps the 10-level page limit. With a compatible Core, normal initialization starts a background migration by default. It builds, verifies and activates the new indexes. Older Core clients cannot access Knowledge after activation.

For rolling upgrades, set `autoMigrateKnowledgeLinkIndexes: false` on each upgraded `PostgresStore` or `KnowledgePG` before initialization. Drain all older clients before removing the setting or running a manual migration. Reopen stores after activation.

A verified migration permits read-only limit inspection, not access by older Core. `KnowledgeCompatibilityError.code` is `KNOWLEDGE_INCOMPATIBLE` for an incompatible layout or `KNOWLEDGE_COMPATIBILITY_UNAVAILABLE` if the adapter cannot verify it.

## Documentation

- [@mastra/pg documentation](https://mastra.ai/integrations/vectors/pg)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/stores/pg/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
