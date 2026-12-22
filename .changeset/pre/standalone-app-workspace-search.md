---
'@mastra/deployer': patch
'mastra': patch
---

Fixed `mastra dev` and `mastra build` getting slow when a standalone app has a `pnpm-workspace.yaml` without a `packages` list, or with a pattern like `**`, and a large data folder. They no longer search the whole project for workspace packages when the app only uses installed packages.
