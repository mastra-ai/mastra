---
'mastra': patch
'create-mastra': patch
---

Fixed three rough edges in projects created with `create-mastra --empty`:

- `process.env` now type-checks out of the box. The generated `tsconfig.json` sets `"types": ["node"]`, which TypeScript 6 needs to load `@types/node`.
- `.env.example` is no longer ignored by the generated `.gitignore`, so it can be committed.
- When Mastra skills are installed, the final message now tells coding agents where to find them, for example `Coding agents: read my-app/.agents/skills/mastra/SKILL.md before writing Mastra code.`
