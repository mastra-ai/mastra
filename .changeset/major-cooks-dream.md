---
'@mastra/psychoscript': minor
'@mastra/playground-ui': patch
'@mastra/core': patch
'mastracode': patch
---

Added `isolation: 'worker'`, which runs each Code Mode program in its own worker thread with a memory limit. Tools still run on the main thread. Use it when one process serves several tenants, or when programs handle content you don't control.

```ts
new PsychoscriptCodeModeProcessor({
  limits: { timeoutMs: 30_000 },
  isolation: 'worker',
  workerOptions: { memoryLimitMb: 128 },
});
```

**Other changes**

- Limits and checkpoint options moved under `limits` and `checkpoints`.
- Progress events are now `data-code-mode-call` data parts, so AI SDK UI clients receive them while a program runs ([#32808](https://github.com/mastra-ai/mastra/issues/32808)).
- Programs use psychoscript's built-in `console`. Its lines arrive in the result's `logs`.
- After a reload, a program waiting for approval shows the calls it made before the pause.
