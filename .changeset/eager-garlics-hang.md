---
'@mastra/e2b': patch
---

Fixed sandbox mounts being lost after `stop()`. Stopping a sandbox now keeps its mount registrations and marks them to be mounted again, so the next `start()` remounts them instead of starting with an empty mount list and no way to reach the filesystems. A filesystem registered while the sandbox is stopping stays registered, a mount that `stop()` detached while it was still in flight stays registered for the next `start()` instead of reporting itself as mounted, and a direct `mount()` at a path that already has a registration replaces the filesystem that was registered there. `unmount()` on a stopped sandbox now forgets the registration (so the next `start()` does not remount a filesystem the caller removed) instead of throwing.
