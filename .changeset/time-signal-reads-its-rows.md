---
'@mastra/core': patch
---

Fixed state signals undoing a thread rename made during a run. Storing a state signal saved the thread read before the signal was computed, so its old title and metadata overwrote changes made since. It now updates only the thread's metadata, on top of the stored thread. State signals no longer save the run's copy of a thread that storage does not have, so a deleted thread stays deleted; no tracking is written for it.

`TimeSignalProvider` now reads the time, zone list and cache key from the latest `current-time` row it wrote, instead of from thread tracking.
