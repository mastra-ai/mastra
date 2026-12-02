---
'@mastra/core': patch
---

Fixed a Knowledge importer run warning twice that its store can't place `path` items. When a new run's start failed, a run it had just ended for an expired lease came back live without its once-per-run warning marker, so its next flush warned again. The marker now clears only once the start commits.
