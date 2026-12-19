---
'@mastra/platform': patch
---

PlatformKnowledge sends typed page writes only to operations that validate page properties on the server. If the server does not confirm support, the client refuses the result instead of retrying a plain write.
