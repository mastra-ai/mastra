---
'@mastra/connect': patch
---

Fixed importing `@mastra/connect` in projects that use zod 3. It failed with `z.looseObject is not a function`, which also broke `@mastra/platform` and the Mastra CLI's `mastra gateway` commands in those projects.
