---
'@mastra/core': patch
---

Fixed durable agents skipping tool payload transforms on streamed tool input. `tool-call-delta` chunks now carry the `input-delta` transform result, as on regular agents, so display redaction covers tool arguments while they stream.
