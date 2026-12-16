---
'@mastra/pg': minor
---

Added PostgreSQL persistence for Enterprise Vault sessions, grants, and bindings. `PostgresStore` now provides the `vault` storage domain.

```ts
import { PostgresStore } from '@mastra/pg';

const storage = new PostgresStore({ id: 'postgres', connectionString: process.env.DATABASE_URL! });
await storage.init();
const vault = await storage.getStore('vault');
```
