---
'@mastra/core': minor
'@mastra/pg': minor
---

Schedules can run in hosts that serve many tenants from one database and drive ticks from outside the process.

- `runScheduleTick({ store, now, dispatch, onError })` runs one tick without a timer for tenant schedules: it dispatches each due occurrence, then advances the row, so a failed dispatch leaves the schedule due for the next tick. `dispatch` receives a deterministic `runId` to dedupe on. Schedules without a tenant are left to the in-process `Scheduler`, so an occurrence is never fired by both. `onError` is required: a dispatch that keeps failing fails on every tick, and this is where it gets reported.
- `SchedulesStorage.forTenant(tenantId)` returns a view limited to one tenant's schedules and triggers; ids only need to be unique per tenant. A store without a tenant claims due schedules of every tenant. Schedules and triggers carry an optional `tenantId`. Implemented for in-memory, Postgres and LibSQL (`@mastra/libsql`); other stores throw.

```ts
const project = schedules.forTenant('org_1:project_1');
await project.createSchedule(schedule);

await runScheduleTick({
  store: schedules,
  now: Date.now(),
  dispatch: fire => queue.enqueue(fire.runId, fire),
  onError: (error, schedule) => logger.error('Schedule dispatch failed', { scheduleId: schedule.id, error }),
});
```

`listDueSchedules(now, limit, { unscoped: true })` returns only rows without a tenant, filtered before the limit; the in-process `Scheduler` uses it, so due tenant rows never crowd unscoped ones out of its batch. `{ tenants: true }` is the opposite, rows with a tenant only, and is what `runScheduleTick` uses. On a tenant view both are ignored and only that tenant's rows come back.

In Postgres, existing rows are untouched. Tenant rows get a generated key and keep their public id in a new `tenant_key` column, unique per tenant, for both schedules and triggers, so tenants can reuse each other's ids and existing ids never block a tenant. The store defines `tenant_id` and `tenant_key` itself, so they are added on startup even with an older `@mastra/core`. `prune()` runs from the root store; a tenant view refuses it. A patch never changes a row's tenant.
