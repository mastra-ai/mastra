---
'@mastra/core': patch
---

Pass `{ strict: true }` to `ctx.state.set(key, value, options)` in a Knowledge importer to stop the run before saving a checkpoint after an item refusal. Accepted writes remain committed and can replay. The default still saves state after individual refusals.
