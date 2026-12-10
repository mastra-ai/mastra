---
'@mastra/factory': minor
---

Platform API keys scoped `factory:manage` can now change Factory settings (project, environment, sandbox variables, source control, intake routes). Only an organization admin can make such a key. `factory:write` keys still work in the Factory but get `403 { "error": "organization_admin_required" }` on settings, and `*` or `factory:*` keys now count as `factory:manage`.
