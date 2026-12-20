---
'@mastra/platform': minor
---

`PlatformKnowledge.searchPages()` now follows the instance's search setting automatically. Hosted Knowledge combines keyword and semantic matches when ready and returns keyword results otherwise. If an older service reports an unknown operation or requires write permission for the new read operation, the client retries with keyword search and uses keyword search for the next five minutes before trying the hosted search again.
