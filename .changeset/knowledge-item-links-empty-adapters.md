---
'@mastra/mongodb': patch
'@mastra/mysql': patch
---

Exposed empty item-link reads through the public Knowledge store. These adapters do not store timelines. The reads return no links for a valid `limit` and refuse out-of-range limits, like the other stores.
