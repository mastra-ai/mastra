---
'mastra': patch
'create-mastra': patch
---

New projects from `create-mastra` and `mastra create` now include a short `AGENTS.md`. It tells coding agents not to write Mastra code from memory, and to load the `mastra` skill and the docs bundled in `node_modules/@mastra/<package>/dist/docs/` first. An `AGENTS.md` that a template already has is kept.
