---
'mastra': minor
'create-mastra': minor
---

Added support for templates in a folder of a GitHub repository. Pass the folder to `--template` in degit format, `<owner>/<repository>[/<path>][#<ref>]`. Only that folder is installed, so it must be a standalone Mastra project.

```bash
npx create-mastra@latest my-app --template mastra-ai/mastra/templates/template-agent-harness#main
```
