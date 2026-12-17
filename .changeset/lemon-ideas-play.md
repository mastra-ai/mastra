---
'@mastra/libsql': minor
---

Added `VaultLibSQL` for persistent Vault sessions, grants and bindings. Use `await store.getStore('vault')` with `LibSQLStore`. Requires `@mastra/core` 1.90.0-alpha.15 or later in the 1.x line.

```ts
import { LibSQLStore } from '@mastra/libsql';

const store = new LibSQLStore({ id: 'app', url: 'file:app.db' });
await store.init();
const vault = await store.getStore('vault');
const binding = await vault?.getBinding({ id: 'worker' });
await store.close();
```
