---
'@mastra/factory': patch
---

Picking a model or pack for a session now starts its next run on the first model of that route, even right after a fallback. A pick that storage fails to save now returns an error instead of reporting success.
