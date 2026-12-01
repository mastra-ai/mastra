---
'mastra': minor
---

Added `mastra project rename` to rename your Mastra platform project. Deploys no longer rename a project, so changing `projectName` in `.mastra-project.json` has no effect on the platform. `mastra deploy`, `mastra server deploy` and `mastra studio deploy` now warn when that local name differs from the platform name, and point you to the new command.

```bash
# Rename the project linked in .mastra-project.json. Its slug and URLs stay the same.
mastra project rename my-new-name

# Or name the project to rename
mastra project rename my-new-name --project my-app
```
