---
'@mastra/core': patch
---

`@mastra/core` now ships the official `mastra` agent skill in its npm package under `skills/mastra`, so skills tooling such as pnpm's agent-skills support and `npx skills experimental_sync` can pick it up from your installed dependencies. The skill is kept in sync with github.com/mastra-ai/skills.
