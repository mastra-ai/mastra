---
'@mastra/pg': patch
---

Improved trace list speed on Postgres. The trace list, and the trace list filtered by thread, now read only the traces they show instead of every stored trace. Existing databases get the new indexes once on startup, and the old root span index that the trace list could not use is removed.
