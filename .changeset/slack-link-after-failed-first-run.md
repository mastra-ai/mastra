---
'@mastra/core': patch
---

Added `channelThreadLinkPosted(metadata)` to `@mastra/core/channels`, so a channel host can tell whether a reply already posted the session link in a thread. A host can keep marking runs as new until it returns true, so a thread whose first run failed before replying still gets its link on the first reply that lands.
