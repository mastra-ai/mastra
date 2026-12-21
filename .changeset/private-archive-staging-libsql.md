---
'@mastra/libsql': patch
---

Added a private LibSQL journal for Knowledge archive staging. It preserves progress across retries, clears and schema resets.
