---
'@mastra/platform': minor
---

Added organization discovery to `MastraPlatform` for user-session tokens: `platform.listOrganizations()` returns the organizations the signed-in user belongs to (id, name, role, and whether it is the current one), `platform.withOrganization(orgId)` returns a new handle scoped to one of them with the same credentials, leaving the original unchanged and dropping any default project, and `platform.organizationId` reads the scope a handle was built with.
