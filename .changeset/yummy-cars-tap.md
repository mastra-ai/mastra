---
'@mastra/rag': patch
---

Fixed slow sentence chunking for long passages full of titles, initials or numbered list items. A 60,000-character passage that took about two seconds to chunk now finishes in a few milliseconds. Chunk text and source offsets are unchanged. Fixes #32950.
