---
'@mastra/ai-sdk': patch
---

Skip empty workflow chunks when streaming tool workflow output, so undefined values are never sent to the stream.
