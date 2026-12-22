---
'@mastra/core': patch
---

Fixed `PIIDetector` streaming custom `detectionTypes` (for example `'aadhaar'`) to the client unredacted. Custom types have no regex, so they were only checked after the stream ended. Streamed text is now held and checked by the model before release, as it already is for `name` and `address`.
