---
'@mastra/rag': patch
---

Fixed token chunking so chunk and overlap boundaries keep complete characters. Multi-byte text (Chinese, Japanese, Hindi, emoji and mixed scripts) no longer comes back corrupted when it is split on token windows, literal replacement characters in the source are kept, and a chunk size too small to hold one character now reports an error instead of returning broken text. Chunk start indexes also point at the chunk's real position when the same text appears again later in the source.
