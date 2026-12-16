---
'@mastra/factory': minor
---

Session agents on Platform sandboxes now restart a sandbox that stopped answering instead of replacing it, so they keep their files, including uncommitted work. The `factory_recreate_sandbox` tool is now the shared `restart_sandbox` tool; agents pass `recreate: true` to get a fresh sandbox when a restart doesn't help.

The workspace panel's sandbox button now restarts too. Its dialog has a "Destroy and recreate it instead" checkbox for when a fresh sandbox is needed, backed by a new `POST /web/user-sessions/:sessionId/sandbox/restart` route.
