---
'@mastra/deployer': patch
---

Kept `mastra dev` and `mastra build` working in projects that don't have `@mastra/schema-compat` installed at their top level, such as pnpm projects. Both now load the JSON Schema validator that ships with Mastra, including builds that set `bundler.externals: false`.
