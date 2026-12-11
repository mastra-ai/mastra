---
'@mastra/rag': patch
---

Fixed the Markdown chunking strategy so retained headings no longer inherit metadata from the previous section. A parent heading immediately followed by a subsection now stays with that subsection instead of becoming a separate chunk with stale metadata.
