---
'@mastra/factory': patch
---

Fixed the Factory MCP server refusing every Claude or Cursor connection on Factories that use Mastra Platform sign-in. The sign-in token doesn't say what role the person has, so the Factory now looks it up in the organization's member list. MCP callers get the same access they have in the Factory UI: viewers can read, members can make changes, admins can change settings.
