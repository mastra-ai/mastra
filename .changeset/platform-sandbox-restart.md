---
'@mastra/platform-workspace': minor
---

Added `restart()` to `PlatformSandbox`. It reboots the sandbox and keeps its files, so `createRestartSandboxTool()` can recover a sandbox that stopped answering commands.

```ts
await sandbox.restart();
```
