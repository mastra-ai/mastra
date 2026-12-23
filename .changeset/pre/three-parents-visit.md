---
"@mastra/core": patch
---

Fixed background tools failing on a process with background-task workers turned off (`workers: false` or `MASTRA_WORKERS=false`). Regular agent runs now run the tool inline, as durable agents already did, instead of returning a dispatch error, and the model is no longer offered the `_background` override when no worker can pick up the task.
