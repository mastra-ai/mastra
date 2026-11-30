---
'@mastra/core': minor
'@mastra/pg': minor
---

Schedules can run in hosts that serve many tenants from one database and drive ticks from outside the process.

- `runScheduleTick({ store, now, dispatch })` runs one tick without a timer: it dispatches each due occurrence, then advances the row, so a failed dispatch leaves the schedule due for the next tick. `dispatch` receives a deterministic `runId` to dedupe on.
- `SchedulesStorage.forTenant(tenantId)` returns a view limited to one tenant's schedules and triggers; ids only need to be unique per tenant. A store without a tenant claims due schedules of every tenant. Schedules and triggers carry an optional `tenantId`. Implemented for in-memory and Postgres (new nullable `tenant_id` column); other stores throw.

```ts
const project = schedules.forTenant('org_1:project_1');
await project.createSchedule(schedule);

await runScheduleTick({ store: schedules, now: Date.now(), dispatch: fire => queue.enqueue(fire.runId, fire) });
```

`listDueSchedules(now, limit, { unscoped: true })` returns only rows without a tenant, filtered before the limit; the in-process `Scheduler` uses it, so due tenant rows never crowd unscoped ones out of its batch. In Postgres, tenant keys carry a leading marker, so a tenant can reuse an id that an unscoped schedule holds with a `/` (unscoped ids may not start with that control character).
