---
'@mastra/core': patch
---

Fixed resuming a suspended agent run whose stored scopes are corrupted. A stored scope list holding a non-string value is now reported as a server error, as durable agents already did, instead of as a 400 that blamed the caller's scopes.
