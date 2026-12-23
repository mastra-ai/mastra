---
'@mastra/core': patch
---

Fixed a rejected durable agent resume changing the `requestContext` you passed in. If the resume is refused, for example because access is denied or the tool call ID is wrong, your context keeps its original values and can safely be reused.
