---
'@mastra/pg': minor
---

Added an experimental `pipeline` option to `PostgresStore`. With it, most workflow run writes take two database round trips where they took five or six, and a checkpoint takes three. Nothing changes without the option.

```ts
const storage = new PostgresStore({ id: 'pg-storage', connectionString: process.env.DATABASE_URL, pipeline: true });
```

The exported `TxClient` type gains an optional `flight` method, so a `TxClient` you wrote yourself keeps working without it.
