---
'@mastra/libsql': minor
---

LibSQL schedules support tenant views: `forTenant(tenantId)` returns a view limited to one tenant's schedules and triggers, as in Postgres.

Existing rows are unchanged. On startup the store adds nullable `tenant_id` and `tenant_key` columns to both schedule tables, defined by the store itself so this works with an older `@mastra/core`. A tenant's row gets a generated `id` and keeps its public id in `tenant_key`, unique per tenant, so tenants can reuse each other's ids. A tenant view refuses `prune()`, and `listDueSchedules(now, limit, { unscoped: true })` returns only rows without a tenant.
