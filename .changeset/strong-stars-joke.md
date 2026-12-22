---
"@mastra/core": minor
---

Added the host-only `Knowledge.restoreDeletedPage()` method. It checks the deletion version and requires the host to confirm write access and ownership before restoring the original page ID. Stores without restore support refuse the operation.
