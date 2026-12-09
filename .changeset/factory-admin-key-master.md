---
'@mastra/factory': minor
'@mastra/auth-studio': patch
---

An admin's Platform API key scoped to `factory:write` now changes the Factory's settings (project, environment, sandbox variables, source control, intake routes) like the admin does — a master key for automation. A key still can't do more than the person who made it, as they are now: a member's `factory:write` key works in the Factory but gets `403 { "error": "organization_admin_required" }` on settings, and a viewer's only reads.

The Factory reads the owner's role from `apiKey.ownerRole` on Platform's `/auth/verify` answer, not from the key's `role` (which Platform reports as `member` for every key). `@mastra/auth-studio` types `StudioApiKey.ownerRole` and refuses a verify answer whose `ownerRole` isn't a string.
