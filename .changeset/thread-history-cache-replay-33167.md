---
'@mastra/core': patch
---

Fixed `subscribeToThread({ withInitialHistory: true })` missing the start of a reply that another server was still streaming when Mastra uses `CachingPubSub`. Reconnecting clients now get the already-streamed text once, followed by the rest of the reply. Fixes [#33167](https://github.com/mastra-ai/mastra/issues/33167).
