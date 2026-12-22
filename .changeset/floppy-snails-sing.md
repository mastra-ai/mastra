---
'@mastra/core': minor
---

Added `runHooks` to report on agent runs from whichever process runs them. Callbacks passed to `stream()` or `generate()` run only in the process that started the run, and only while its stream is open. On durable agents, they stop being called when that process exits or its stream ends, even though another process continues the run. `runHooks` are part of the Agent or `Mastra` config, so every process runs them.

```ts
const agent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  instructions: 'You answer support questions.',
  model: 'openai/gpt-6.2-sol',
  durable: { executionEngine: 'evented' },
  runHooks: {
    onStepFinish: async ({ eventId, runId, usage }) => {
      await usageStore.record({ eventId, runId, tokens: usage.totalTokens });
    },
    onError: async ({ runId, error }) => {
      logger.error(`Run ${runId} failed: ${error.message}`);
    },
  },
});
```

The hooks are `onStepFinish`, `onFinish`, `onError`, `onSuspend`, and `onTitleGenerated`. Hooks set on `Mastra` run for every registered agent, sub-agents included, before the agent's own. A hook that throws is tried up to 3 times, then the run continues. A hook that hasn't settled within 30 seconds isn't tried again: the run continues without waiting for it. Each event has a stable `eventId`, so hooks can ignore repeated deliveries. Agents on Inngest don't call `onStepFinish` or `onFinish` yet, and call `onError` only for failures a model step reports, such as a failed model call or structured output that fails validation.
