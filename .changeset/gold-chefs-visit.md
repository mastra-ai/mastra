---
'@mastra/factory': patch
---

Fixed the Files and Changes panels of a session saying the sandbox isn't running after a server restart, on another replica, or after an idle session was unloaded. On Platform and E2B sandboxes they now show the session's files and changes without waking the workspace first.
