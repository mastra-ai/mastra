---
'@mastra/factory': minor
---

The Factory now gives every caller one of three access levels, and refuses what their level doesn't allow:

- **Read:** look at the Factory. Readers can make `GET` requests, mark their own attention items read, archived or restored, dry-run intake, and open a session to watch it (a `factory:read` key watches through the session's `GET` routes instead, since opening can start a session or a thread). Over MCP they get only the lookup tools. Anything else answers `403 { "error": "read_only" }`.
- **Write:** also start sessions, move cards, answer approvals, and change their own settings.
- **Admin:** also change the Factory's settings: the project, its environment, sandbox variables and source control. Others get `403 { "error": "organization_admin_required" }`.

**People** get the level of their organization role: `viewer` reads, `admin` and `owner` administer, other roles write. When a Platform or WorkOS sign-in can't say the caller's role in the organization they act in, they're refused with `403 { "error": "forbidden" }` instead of being guessed at. MCP over OAuth acts as the signed-in person.

**Platform API keys** need a Factory scope: `factory:read` reads, `factory:write` writes. A key can't do more than its owner, and Platform reports a key's owner as a member, so no key changes the Factory's settings. Keys without a scope, or scoped to anything else (`org:read` and `org:write` included), are refused with `403 { "error": "forbidden" }`.

`GET /auth/me` now reports `user.access` (`read`, `write` or `admin`) so the UI can hide changes it would refuse.

**Migrating:** recreate Platform API keys used with the Factory with a `factory:read` or `factory:write` scope; unscoped and `org:*` keys stop working. Viewers can no longer change things, and members can no longer change the Factory's project, environment, sandbox variables or source control. Give people who need those an `admin` role.
