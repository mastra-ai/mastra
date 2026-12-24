---
'@mastra/server': patch
---

Fixed `GET /workflows/:workflowId/runs` loading every run of a workflow at once. The route now returns at most 100 runs per page, and uses that size when no page size is sent. A `perPage` or `limit` above 100 returns a 400 error. The agent builder runs route follows the same limits.

To read more than 100 runs, request each page:

```ts
const { runs, total } = await client.getWorkflow('my-workflow').runs({ page: 1, perPage: 100 });
```
