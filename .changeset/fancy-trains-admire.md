---
'@mastra/pg': patch
---

Durable workflow writes take fewer database round trips when the `pipeline` option is on. Step starts and other guarded appends, step result merges, checkpoints, header updates, run deletes and ownership claims of a stored run now send their reads together and their writes together with `COMMIT`, so most of them take two round trips instead of five or six.

```ts
const storage = new PostgresStore({
  id: 'pg-storage',
  connectionString: process.env.DATABASE_URL,
  pipeline: true,
});
```

Without the option, they send the same statements one at a time as before. The one difference: a successful claim of a run that another owner already claimed also reads the run's owner, one statement more.
