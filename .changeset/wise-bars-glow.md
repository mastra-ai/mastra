---
'@mastra/factory': patch
---

Factory sessions with a GitHub repository no longer rewrite unchanged GitHub token refresh details, or an unchanged memory settings row, into the request context on every lookup, so agents can reuse their workspace and memory lookups within a run instead of repeating them.
