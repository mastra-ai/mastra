---
'@mastra/auth-workos': minor
---

Added an `organizationId` option to `MastraAuthWorkos` that only lets active members of one WorkOS organization sign in. Use it when several deployments share a WorkOS project.

```ts
new MastraAuthWorkos({ organizationId: 'org_123' });
```

The option defaults to the `WORKOS_ORGANIZATION_ID` environment variable. **If your deployment already sets that variable**, for example for `MastraRBACWorkos`, users outside that organization can no longer sign in after you upgrade. Without the option or the variable, nothing changes.
