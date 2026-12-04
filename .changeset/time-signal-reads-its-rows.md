---
'@mastra/core': patch
---

Fixed state signals undoing a thread rename made during a run. Storing a state signal saved the thread read before the signal was computed, so its old title and metadata overwrote changes made since. It now updates only the thread's metadata, on top of the stored thread. A thread deleted during the run stays deleted: the state signal's tracking now creates a thread only when storage never had it.

`TimeSignalProvider` now reads the time, zone list and cache key from the latest `current-time` row it wrote, instead of from thread tracking.
