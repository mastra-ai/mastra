---
'@mastra/deployer': patch
---

Kept `mastra dev` starting in projects that don't have `@mastra/schema-compat` installed at their top level, such as pnpm projects. The dev server now loads the JSON Schema validator that ships with Mastra.
