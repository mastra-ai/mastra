---
'mastra': patch
---

Fixed `mastra env` and `mastra db` failing with "No organizations found." when using `MASTRA_API_TOKEN`. When `MASTRA_ORG_ID` is set, the CLI now uses it directly without listing organizations, so it works with tokens that cannot list them. The org ID is shown in place of the org name in this case.
