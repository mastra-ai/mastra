---
'mastra': patch
---

Fixed `mastra api` observability commands (`trace`, `span`, `log`, `score`, `metric`, `feedback`) returning 403 `Project access denied` for users who belong to several organizations. The CLI now sends `X-Mastra-Organization-Id` from `MASTRA_ORGANIZATION_ID` or `.mastra-project.json`, the same way `learning` commands do, so hosted observability reads the linked project even when your default organization is a different one.
