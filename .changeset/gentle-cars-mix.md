---
'@mastra/platform': patch
---

PlatformKnowledge forwards Core's batched pin reads, `getPagesAtPaths` and `listPinsByTier`, so an agent turn's pinned context costs fewer requests. Against a Knowledge service that doesn't have them yet, the client answers from the single-item operations once and then lets Core read item by item.
