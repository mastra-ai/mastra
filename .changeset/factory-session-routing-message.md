---
'@mastra/code-sdk': patch
'@mastra/factory': patch
---

Fixed the error shown when a session started by the Factory has no usable credential because model routing sends it to personal credentials. It told people to connect a provider, which couldn't help. It now says to switch model routing to Factory.
