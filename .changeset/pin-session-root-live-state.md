---
'@mastra/core': patch
'@mastra/factory': patch
---

Fixed `submit_plan` failing with "this session has no workspace root" in Factory sessions on remote sandboxes. A dynamic workspace that records the session's root after the session is created (for example, a remote sandbox that only learns its checkout directory on its first file operation) now writes to the live session state instead of a discarded pre-session copy, so later turns such as planning after triage see the root.
