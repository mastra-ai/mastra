---
'@mastra/core': patch
---

Fixed suspended agent runs saving the whole conversation again for every step. Long tool-calling runs that wait for approval now store much smaller snapshots, and resuming them restores the same step history as before.
