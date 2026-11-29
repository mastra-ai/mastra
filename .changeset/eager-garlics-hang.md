---
'@mastra/e2b': patch
---

Fixed sandbox mounts being lost after `stop()`. Stopping a sandbox now keeps its mount registrations and marks them to be mounted again, so the next `start()` remounts them instead of starting with an empty mount list and no way to reach the filesystems. A filesystem registered while the sandbox is stopping stays registered.
