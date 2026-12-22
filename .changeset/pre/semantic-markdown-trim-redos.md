---
'@mastra/rag': patch
---

Fixed `SemanticMarkdownTransformer` slowing to seconds on a line with a long run of whitespace followed by text. Trimming the line no longer takes quadratic time.
