---
'@mastra/platform-workspace': minor
---

`PlatformFactorySandbox` now forwards `reattach` from the sandbox context, so Factory can attach to a session's sandbox without ever creating a new one.

**Behavior change with `reattach: 'required'`**

A sandbox that is destroyed after it was attached is no longer replaced by a new one on the next call. Commands and file operations now throw a `SandboxError` with code `SANDBOX_REATTACH_FAILED` where they used to throw `SandboxDestroyedError`, and every later call fails the same way. With the default `reattach: 'best-effort'`, nothing changes.

Before:

```ts
import { SandboxDestroyedError } from '@mastra/platform-workspace';

try {
  await sandbox.executeCommand('git status');
} catch (error) {
  if (error instanceof SandboxDestroyedError) {
    // the next call starts a new sandbox
  }
}
```

After:

```ts
import { SandboxError } from '@mastra/core/workspace';

try {
  await sandbox.executeCommand('git status');
} catch (error) {
  if (error instanceof SandboxError && error.code === 'SANDBOX_REATTACH_FAILED') {
    // the sandbox is gone; clear the stored sandboxId to start a new one
  }
}
```
