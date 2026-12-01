---
'@mastra/core': patch
---

Fixed a tool call that waits for approval running without an answer after a restart or deploy. When a session is reopened, a call saved with a suspended run is now approved only if one of the thread's permission rules allows its tool. Session-wide auto-approve no longer approves it, because a reopened session starts with the host's default for that setting instead of what the user chose.
