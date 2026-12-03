---
'@mastra/pg': minor
---

Added an experimental `pipeline` option to `PostgresStore`. With it, workflow run writes that use a transaction take two database round trips where they took five or six (a checkpoint three, four when it builds on another run's state). A pool you pass yourself gets the same when you create it with `new Pool({ pipeline: true })`; otherwise nothing changes.

```ts
const storage = new PostgresStore({ id: 'pg-storage', connectionString: process.env.DATABASE_URL, pipeline: true });
```

The exported `TxClient` type gains an optional `flight` method, so a `TxClient` you wrote yourself keeps working without it.
