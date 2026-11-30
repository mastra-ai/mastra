---
'mastracode': minor
---

Added `mastracode --new --isolated` and `/new --isolated`, which start a thread with no memory of earlier threads. Its observations and recall stay inside the thread, and Knowledge is off for it. `--isolated` needs `--new`, and `/new --isolated` works only in a local session.
