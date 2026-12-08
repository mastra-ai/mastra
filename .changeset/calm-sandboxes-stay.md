---
'@mastra/platform': minor
---

A sandbox from `getSandbox()` that is destroyed while you use it is no longer replaced by a new one. Its commands and file calls now throw a `SandboxError` with code `SANDBOX_REATTACH_FAILED` where they used to throw `SandboxDestroyedError`, and every later call fails the same way.

```ts
// Before
if (error instanceof SandboxDestroyedError) {
  // ...
}

// After
if (error instanceof SandboxError && error.code === 'SANDBOX_REATTACH_FAILED') {
  // ...
}
```
