---
'@mastra/platform': minor
---

Added `sandboxes.exec()` to run a command in a sandbox through the Platform and get its output, whichever provider runs the sandbox. No connection to the provider is opened from your process.

```ts
const result = await platform.sandboxes.exec(sandboxId, 'npm test', { cwd: 'app', timeoutSeconds: 120 });
console.log(result.exitCode, result.stdout);
```
