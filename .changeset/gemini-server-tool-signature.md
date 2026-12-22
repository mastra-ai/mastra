---
'@mastra/core': patch
---

Fixed Gemini requests failing with HTTP 400 on the step after a Google server tool, such as Google Search, ran alongside a local tool. The thought signatures Gemini attaches to the tool call and its result are now both kept and sent back on the right part.
