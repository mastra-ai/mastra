---
'@mastra/psychoscript': minor
---

Added `isolation: 'worker'` to run each Code Mode program in its own worker thread. The default, `isolation: 'in-process'`, keeps running programs on the main thread. Tools still run on the main thread with the call's context (request context, tracing, database clients). A program that uses more than `workerOptions.memoryLimitMb` (default 128), including binary data such as `Uint8Array`, or that stops responding (for example a regular expression that runs too long), fails with `MemoryLimitExceeded` or `TimeoutExceeded` while the process keeps serving other requests. Starting the worker adds roughly 50 to 100 ms to each `execute` call.

```ts
new PsychoscriptCodeModeProcessor({
  isolation: 'worker',
  workerOptions: { memoryLimitMb: 128 },
  timeoutMs: 30_000,
});
```
