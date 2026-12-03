---
'@mastra/pg': minor
---

Added an experimental `pipeline` option to `PostgresStore`. With it on, the store's pool uses query pipelining: a transaction sends `BEGIN` and its statements without waiting for each reply, so most transactions save a round trip to the database. A transaction that sets an isolation level above read committed still waits for `BEGIN`, and one with a deadline sends every statement on its own. This matters most when the database is far from the application.

```ts
const storage = new PostgresStore({
  id: 'pg-storage',
  connectionString: process.env.DATABASE_URL,
  pipeline: true,
});
```

A pool you pass yourself gets the same behavior when it is created with `new Pool({ pipeline: true })`. It works through PgBouncer in transaction mode. Don't combine it with a pool-level `query_timeout`: a timeout closes the connection and fails every query in flight on it. When a timeout or a lost connection hits a transaction whose last statements were sent together with `COMMIT`, the server may still commit them, so that transaction's outcome is unknown, as when a connection is lost after `COMMIT` was sent.

The exported `TxClient` type gains an optional `flight` method that sends several statements together. A `TxClient` you wrote yourself keeps working without it; its statements run however that client runs them.
