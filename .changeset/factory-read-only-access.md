---
'@mastra/factory': minor
---

The Factory now honors read-only access. People whose only organization role is `viewer`, and Platform API keys whose scope grants `factory:read` or `org:read` but no write permission, can look at the Factory but not change it: writes answer `403 { "error": "read_only" }`, and over MCP they get only the lookup tools. They also can't connect GitHub or Linear, or use Mastra's built-in MCP server when the Factory's own MCP endpoint is off. Keys granted `factory:write` or `org:write` can change things, even alongside a read permission. A scoped key granting none of these is refused. When a sign-in reports roles but none for the organization the caller acts in, they're treated as a viewer there; a provider that reports no roles at all still grants write. `GET /auth/me` now reports `user.access` (`read` or `write`) so the UI can tell.
