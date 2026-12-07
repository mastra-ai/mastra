---
'@mastra/core': patch
---

Fixed agent runs on a thread being stopped when the lease backend loses their thread lease while it is still live, for example when Redis evicts keys under memory pressure. The run now tries to take its lease back, and keeps going when it succeeds. It logs a warning so the eviction stays visible. A run still stops when another run holds the thread, or when the lease can't be taken back.
