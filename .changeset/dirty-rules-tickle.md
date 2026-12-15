---
'@mastra/core': minor
'@mastra/clickhouse': patch
'@mastra/cloudflare': patch
---

Added Enterprise Vault for scoped grants, audited requests and recoverable server and sandbox bindings, with an in-memory store and a storage domain contract.

```ts
import { Vault } from '@mastra/core/vault/ee';

const vault = new Vault({ onAudit: event => console.log(event) });
```
