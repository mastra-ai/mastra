---
'mastra': patch
---

Headless deploys (`MASTRA_API_TOKEN` set) that are missing `MASTRA_ORG_ID` or `MASTRA_PROJECT_ID` now name only the missing variable, say where to find each ID (`mastra auth orgs`, `.mastra-project.json`, `mastra projects list`, or the dashboard), and link to the CI/CD docs.

```
MASTRA_PROJECT_ID is required when MASTRA_API_TOKEN is set.
  MASTRA_PROJECT_ID: copy `projectId` from .mastra-project.json, run `mastra projects list`, or copy it from the Mastra dashboard.
See https://mastra.ai/reference/cli/mastra#cicd-usage
```
