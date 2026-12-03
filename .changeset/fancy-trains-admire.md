---
'@mastra/pg': patch
---

With `pipeline: true`, most workflow run writes on Postgres now take two database round trips where they took five or six. Nothing changes without the option.

```ts
const storage = new PostgresStore({
  id: 'pg-storage',
  connectionString: process.env.DATABASE_URL,
  pipeline: true,
});
```
