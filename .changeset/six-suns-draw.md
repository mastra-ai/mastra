---
'@mastra/server': minor
---

Added `expectedItemVersion` to dataset item updates. The server returns HTTP 409 if the item changed or HTTP 501 if version checks are unavailable.
