---
'@mastra/server': patch
'@mastra/slack': patch
'@mastra/core': patch
---

Fixed the channel installations route so it serves a listing from storage when the provider supports it, instead of waiting on provider initialization.
