---
'@mastra/pg': patch
---

Fixed `listMessages` with `include` returning the wrong message when another message in the thread had the same timestamp. When no include asks for surrounding messages, the requested ids are now read in one keyed query, which is also much faster for large id lists.
