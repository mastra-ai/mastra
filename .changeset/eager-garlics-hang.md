---
'@mastra/e2b': patch
---

Fixed E2B sandbox mounts being lost after stop(). Stopping a sandbox now re-registers its mounts as pending, so the next start() remounts them instead of starting with an empty mount list and silently unmounted filesystems. Fixes #30682
