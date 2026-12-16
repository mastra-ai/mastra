---
'@mastra/core': minor
---

Storage adapters can now look up Vault session and grant schemas through `@mastra/core/storage`.

```ts
import { TABLE_SCHEMAS, TABLE_VAULT_GRANTS, TABLE_VAULT_SESSIONS } from '@mastra/core/storage';

const sessions = TABLE_SCHEMAS[TABLE_VAULT_SESSIONS];
const grants = TABLE_SCHEMAS[TABLE_VAULT_GRANTS];
```
