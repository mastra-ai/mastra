---
'@mastra/factory': patch
---

Self-managed Factory deployments that set `WORKOS_ORGANIZATION_ID` now accept only active members of that WorkOS organization, in the web app and on the MCP endpoint. Anyone else is told on the sign-in page that their account isn't a member.
