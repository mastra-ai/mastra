---
'@mastra/factory': minor
---

The Factory now honors read-only access. People whose only organization role is `viewer`, and Platform API keys whose scope grants `factory:read` or `org:read` but no write permission, can look at the Factory but not change it.

- **What they can do:** make `GET` requests, open a session to watch it (a read-scoped key only a session that exists, without naming a thread), mark their own attention items read, archived or restored, mark them all read, and dry-run intake. Over MCP they get only the lookup tools.
- **What they can't:** anything else answers `403 { "error": "read_only" }`, including connecting GitHub or Linear, and Mastra's built-in MCP server when the Factory's own MCP endpoint is off.
- **Keys:** `factory:write` or `org:write` can change things, even alongside a read permission. A scoped key granting none of these is refused with `403 { "error": "forbidden" }`.
- **Roles:** when a sign-in reports roles but none for the organization the caller acts in, they're treated as a viewer there; so is a Platform sign-in whose role in the organization Platform couldn't report (a pinned Factory whose role lookup failed). A provider that reports no roles at all still grants write.

`GET /auth/me` now reports `user.access` (`read` or `write`) so the UI can hide changes it would refuse.

**Migrating:** viewers and read-scoped keys could change the Factory before; now they get `403`. If a person or integration needs to make changes, an organization admin gives the person a role other than `viewer`, or creates a key scoped to `factory:write`.
