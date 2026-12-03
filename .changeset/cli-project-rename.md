---
'mastra': minor
---

Added `mastra project rename` to rename your Mastra platform project. Deploys no longer rename a project, so changing `projectName` in `.mastra-project.json` has no effect on the platform. `mastra deploy`, `mastra server deploy` and `mastra studio deploy` now warn when that local name differs from the platform name, and point you to the new command.

`--project` on `mastra project rename` and the `mastra env` commands now matches a project by ID, then slug, then name, and asks for the ID or slug when more than one project has that name, instead of picking one.

```bash
# Rename the project linked in .mastra-project.json. Its slug and URLs stay the same.
mastra project rename my-new-name

# Or name the project to rename
mastra project rename my-new-name --project my-app
```
