---
'@mastra/core': patch
---

`TimeSignalProvider` now reads the time, zone list and cache key from the latest `current-time` row it wrote, instead of from thread tracking. This alone does not keep a thread rename made during a run: the runner still saves the whole thread when it stores a state signal, and that save is a separate change.
