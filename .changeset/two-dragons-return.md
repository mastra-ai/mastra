---
'mastra': patch
---

Projects created from a Mastra preview build now keep working after setup. When `create-mastra` runs against the Mastra preview registry, the new project gets an `.npmrc` that points there, so later installs with package managers that read the project's `.npmrc` (npm, pnpm, Yarn 1 and Bun) can still find the preview packages. Yarn 2+ ignores `.npmrc`; set `npmRegistryServer` in `.yarnrc.yml` to the same registry instead.

```bash
npm_config_registry=https://us-central1-npm.pkg.dev/mastra-cloud/mastra-npm-virtual/ \
  pnpm dlx create-mastra@my-branch
```
