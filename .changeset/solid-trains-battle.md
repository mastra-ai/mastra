---
'@mastra/server': patch
---

Reserved the `mastra__modelSelection` request context key, so a request body can't choose the model `ModelSelectionProcessor` uses for a durable agent run, including when the run is resumed.
