---
'@mastra/mssql': patch
---

Fixed five problems in the SQL Server store:

- Starting a store with a new `schemaName` no longer fails when several storage domains create the schema at the same time. The error wrongly blamed missing privileges.
- `saveScore` returns the `id` the score is stored under. Saving a score again with the same `id` replaces it instead of failing.
- Listing traces by `endedAt` treats running traces as the newest, like the PostgreSQL store.
- `persistWorkflowSnapshot` stores the `createdAt` and `updatedAt` it is given.
- Agents keep the `visibility` they are created or updated with. An agent with an `authorId` is `private` by default.
