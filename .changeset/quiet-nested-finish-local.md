---
'@mastra/core': patch
---

Fixed `publishNestedFinish: false` being ignored on the evented engine when a nested workflow's end is delivered in the publishing process without serialization. This includes `localOnly` events on a broker such as `@mastra/redis-streams` with a store that has no step guards, where each nested finish was written to the broker's `workflows-finish` topic.
