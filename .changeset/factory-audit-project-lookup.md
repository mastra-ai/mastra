---
'@mastra/factory': patch
---

`AuditDomain` now takes a project lookup with just `ensureReady` and `get`, like the route classes, so a host can serve the audit trail for one project only. Mastra Platform uses this to serve a Factory's run starts, which the new session page's activity band counts, without exposing other projects in the same database.

```ts
const audit = new AuditDomain({
  auth,
  audit: environment.audit,
  projects: {
    ensureReady: () => environment.projects.ensureReady(),
    get: async args => (args.id === factoryProjectId ? environment.projects.get(args) : null),
  },
});
```
