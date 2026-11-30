---
'@mastra/libsql': patch
---

Schedule tables created by earlier releases now get the new `tenant_id` column on startup, defined by the store itself so it is added even with an older `@mastra/core`, so reading them no longer fails with `no such column: tenant_id`. LibSQL does not support tenant-scoped schedule views yet.

`listDueSchedules` accepts `{ unscoped: true }` to return only rows without a tenant.
