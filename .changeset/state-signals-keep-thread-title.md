---
'@mastra/core': patch
---

Fixed state signals undoing a thread rename made while a run was going. State signals no longer write their tracking into thread metadata. The runtime now reads each lane's cache key, mode and version from its own rows in message history. When a lane's snapshot has left the context window, it loads that snapshot and the deltas after it from storage.

Threads that already hold `metadata.mastra.stateSignals` from earlier versions still restore their old rows. The runtime no longer updates that entry.
