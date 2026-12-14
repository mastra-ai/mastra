---
'mastra': patch
'create-mastra': patch
---

New projects from `create-mastra` and `mastra create` now include a short `AGENTS.md`. It tells coding agents to check Mastra APIs and model IDs instead of writing them from memory. It points them to the Mastra skill, or, when no skill is installed, to the docs bundled in `node_modules/@mastra/*/dist/docs/`. An `AGENTS.md` that a template already has is kept.
