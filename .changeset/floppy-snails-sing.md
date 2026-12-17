---
'@mastra/core': minor
---

Added `runHooks` to report on agent runs. Unlike callbacks passed to `stream()` or `generate()`, `runHooks` are part of the Agent or `Mastra` config, so they report on every run without each call passing them.

```ts
const agent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  instructions: 'You answer support questions.',
  model: 'openai/gpt-6.2-sol',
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

The hooks are `onStepFinish`, `onFinish`, `onError`, `onSuspend`, and `onTitleGenerated`. Hooks set on `Mastra` run for every registered agent, sub-agents included, before the agent's own. A hook that throws is tried up to 3 times, then the run continues. A hook that hasn't settled within 30 seconds isn't tried again: the run continues without waiting for it. Each event carries an `eventId` that identifies it. Durable engines don't call `runHooks` yet.
