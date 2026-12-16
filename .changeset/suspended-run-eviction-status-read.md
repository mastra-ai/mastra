---
'@mastra/core': patch
---

Fixed evicting a suspended workflow run stored with storage v1 (`storageVersion: 1`), which read the run's whole snapshot just to check its status. The status is now read on its own, so a suspended run with a large input no longer pays a full snapshot read and re-serialization every time its last watcher disconnects, while reopening or resuming the evicted run still works. Fixes #33317.
