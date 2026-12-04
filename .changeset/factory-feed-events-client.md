---
'@mastra/client-js': minor
---

Added `Factory.feedEvents({ signal })`, which opens a project's live feed under the Factory's base path and returns the open `text/event-stream` response. A refused feed fails with `FactoryRequestError`.
