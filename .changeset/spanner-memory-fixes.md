---
'@mastra/spanner': patch
---

Fixed `updateThread` returning no title when only the metadata was updated, and `listMessages` finding nothing when its metadata filter contained `null`.
