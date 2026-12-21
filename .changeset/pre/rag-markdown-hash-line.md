---
'@mastra/rag': patch
---

Fixed markdown chunking with `headers` merging a section into the next one when the section's last line started with `#` but was not a configured header (for example `#### Note`, `#1 rule` or `#hashtag`). The merged chunk also got the next section's metadata. Each section now stays its own chunk with its own metadata.
