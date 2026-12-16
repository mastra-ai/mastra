---
'@mastra/core': patch
---

Fixed an unhandled rejection when a durable or evented agent run is aborted after a provider error. The terminal finish no longer chains a new promise onto an output promise the abort already caught.
