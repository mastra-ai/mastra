---
'@mastra/core': patch
---

Fixed durable agent `resume()` so it checks that the caller may run the agent before taking over a run left behind by a crashed process. Previously, a caller without permission could restart the abandoned run before being rejected.
