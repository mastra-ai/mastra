---
'@mastra/factory': patch
---

Fixed the Factory MCP server refusing every Claude or Cursor connection on Factories that use Mastra Platform sign-in and are pinned to an organization. The sign-in token doesn't say what role the person has, so the Factory now looks it up in the organization's member list.

- MCP callers get the same access they have in the Factory UI: viewers can read, members can make changes, admins can change settings.
- A role change or removal takes effect within a minute.
- If the member list can't be fetched, the call fails with a server error instead of sending the person back to sign in.
- Without `MASTRA_PLATFORM_ACCESS_TOKEN` or `MASTRA_PLATFORM_SECRET_KEY`, MCP callers get `403 forbidden` and the Factory warns at startup.
- A token for another organization now gets `organization_forbidden` instead of `forbidden`.
