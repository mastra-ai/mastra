---
'@mastra/core': minor
---

Added optional Knowledge withdrawal records for pages, notes and sequence items. Guarded reads omit withdrawn content, and guarded imports reject withdrawn sources without changing ordinary deletion.

Guarded leased importers can replay verified receipts and repair visible links without exposing run history. Moves and removals that need unchecked subtree, binding or dependent-link reads remain unsupported.
