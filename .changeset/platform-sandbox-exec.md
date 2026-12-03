---
'@mastra/platform': minor
---

Added `sandboxes.exec()` to run a command in a sandbox through the Platform and get its output. No connection to the sandbox is opened from your process.

Sandboxes from `createSandbox` and `getSandbox`, and file systems from `getFilesystem`, run on E2B, whatever `SANDBOX_PROVIDER` is set to.

```ts
const result = await platform.sandboxes.exec(sandboxId, 'npm test', { cwd: 'app', timeoutSeconds: 120 });
console.log(result.exitCode, result.stdout);
```
