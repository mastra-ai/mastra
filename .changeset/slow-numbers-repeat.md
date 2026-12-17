---
'@mastra/core': patch
---

Fixed regular agents not saving custom `data-*` parts that an output processor with `processDataParts: true` held and released later. Parts released at the next step, at the start of the reply, or when the reply ends (including parts written in `processOutputStep`) are now saved to the thread, matching what was streamed and what durable and evented agents already save.
