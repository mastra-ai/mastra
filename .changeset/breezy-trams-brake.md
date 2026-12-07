---
'@mastra/core': patch
---

Fixed agent runs on a thread being stopped when the lease backend loses their thread lease while it is still live, for example when Redis evicts keys under memory pressure. The run now takes its lease back and keeps going when no other run holds the thread, and logs a warning so the eviction stays visible. A run still stops when another run took the thread.
