---
'@mastra/core': minor
'@mastra/inngest': patch
---

Durable agents now log a warning when a call passes functions or processors that exist only in the process that started the run, such as `onFinish`, `stopWhen`, or `outputProcessors`. Steps that run in another process can't call them. The warning names where to configure the option instead. Set `durable.callScopedOptions` to `'throw'` to reject such calls or `'off'` to silence the warning.

```ts
const mastra = new Mastra({
  agents: { agent },
  durable: { callScopedOptions: 'throw' },
});
```

Fixed steps on another process running the agent's error processors when the call passed its own `errorProcessors`. They now run neither, as the warning says.
