---
'@mastra/rag': patch
---

Fixed Markdown chunking with `returnEachLine: true` dropping table rows, fenced code blocks, and lines containing a pipe. Every line of these blocks is now returned as its own chunk with the correct section metadata. Fixes [#33144](https://github.com/mastra-ai/mastra/issues/33144).
