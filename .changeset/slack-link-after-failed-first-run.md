---
'@mastra/core': patch
---

Added `channelThreadLinkClaimed(metadata)` to `@mastra/core/channels`. It tells a channel host whether a reply in a thread has claimed the session link. The reply tool takes this claim before it posts and releases it when the post fails, so it is a claim, not proof of delivery. A host can keep marking runs as new until it returns true, so a thread whose first run failed before replying still gets its link on the first reply that lands.
