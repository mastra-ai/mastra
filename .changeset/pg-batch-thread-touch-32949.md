---
'@mastra/pg': patch
---

Message saves that span several threads now set every thread's last-updated time in one database statement instead of one per thread, so multi-thread imports and replays make fewer database round trips. Fixes #32949.
