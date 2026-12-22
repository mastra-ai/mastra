---
'@mastra/code-sdk': patch
'@mastra/factory': patch
---

Fixed the error shown when a session started by the Factory has no usable credential because model routing is set to Personal. It told people to connect a provider, which couldn't help. It now says to switch model routing to Hybrid or Factory.
