---
'@mastra/core': patch
---

Fixed `toModelOutput` being ignored for tools that run in the browser when Observational Memory is on. The model received the raw tool result, such as a full base64 screenshot, instead of the mapped output.
