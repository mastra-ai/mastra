---
'@mastra/pg': minor
---

Added an experimental `pipeline` option to `PostgresStore`. It creates the store's pool with query pipelining, so store code can send a transaction's statements without waiting for each reply. Storage domains that group their statements this way take fewer round trips; on its own, the option leaves every transaction's round trips as they were.

```ts
const storage = new PostgresStore({ id: 'pg-storage', connectionString: process.env.DATABASE_URL, pipeline: true });
```

The exported `TxClient` type gains an optional `flight` method, so a `TxClient` you wrote yourself keeps working without it.
