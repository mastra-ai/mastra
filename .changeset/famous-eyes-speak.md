---
'@mastra/factory': minor
---

Added storage migrations that you run from a script, separately from starting the server. Factory records each migration's progress in a `factory_migrations` table, so a deploy applies a migration once, an interrupted run resumes where it stopped, and only one run works on a database at a time.

Add a migrate script to your Factory Server project:

```typescript
// src/migrate.ts
import { MastraFactory, runFactoryMigrateCommand } from '@mastra/factory';
import { storage } from './mastra/storage';

const factory = new MastraFactory({ storage });
const exitCode = await runFactoryMigrateCommand({ factory, argv: process.argv.slice(2) });
await storage.close();
process.exit(exitCode);
```

Run it with no arguments to apply pending migrations, `--status` to see where each migration stands, or `--dry-run` to also estimate what each would change. `--status` and `--dry-run` never change the database, and exit `0` whenever the inspection succeeds, even with migrations pending. An apply run exits `0` when the database is up to date, `1` on a failure, `2` when work remains, and `3` when another run is already migrating.

`factory.migrate()` and `migrateFactoryStorage()` give the same control from code, and `prepare()` now logs a line when a migration hasn't finished. This release includes no migrations yet, so the first run only creates the `factory_migrations` table. See the Storage migrations page in the Factory docs.
