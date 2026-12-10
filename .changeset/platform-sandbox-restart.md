---
'@mastra/platform-workspace': minor
---

Added `restart()` to `PlatformSandbox`. It reboots the sandbox and keeps its files, so agents get the workspace's restart tool and can recover a sandbox that stopped answering commands. Background processes started before the restart now read as stopped instead of still running. A `PlatformSandbox` that hasn't started yet, like one built on a new server process, finds its sandbox through the proxy by its `id` before restarting it.

```ts
await sandbox.restart();
```
