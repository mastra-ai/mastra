---
'@mastra/react': patch
---

The traces page no longer flashes between its skeleton and the explorer when the observability capabilities request fails. A failed capabilities request is no longer sent again each time another part of the page mounts.
