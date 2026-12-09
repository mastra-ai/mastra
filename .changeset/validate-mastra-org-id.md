---
'mastra': patch
---

`mastra deploy`, `mastra studio deploy` and `mastra server deploy` now reject a `MASTRA_ORG_ID` that isn't an organization ID (`org_…`) before contacting the platform, instead of saving the invalid value to `.mastra-project.json`.
