---
'mastra': patch
---

Projects created from a Mastra preview build now keep working after setup. When `create-mastra` runs against the Mastra preview registry, the new project gets an `.npmrc` that points there, so later installs can still find the preview packages.

```bash
npm_config_registry=https://us-central1-npm.pkg.dev/mastra-cloud/mastra-npm-virtual/ \
  pnpm dlx create-mastra@my-branch
```
