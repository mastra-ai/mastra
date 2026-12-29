---
'@mastra/convex': patch
---

Prevent concurrent thread metadata updates from overwriting each other across processes. Run `npx convex deploy` and restart your application to enable atomic updates. Older deployments keep the previous process-local behavior and log a warning.
