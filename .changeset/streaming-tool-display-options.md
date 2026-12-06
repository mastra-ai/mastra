---
'@mastra/core': minor
---

Added three opt-in options to the object form of a channel adapter's `streaming` config, for runs that render tools with a `toolDisplay` function. Defaults are unchanged.

- `groupTasks: 'plan' | 'timeline'` groups the task updates your `toolDisplay` function streams into one plan block or a step timeline, like the built-in `'grouped'` and `'timeline'` modes.
- `holdToolsUntilText: true` holds tool messages until the run produces its first text, then posts them before that text. An approval request, an error, an abort, or the end of the run releases them, so nothing is dropped. Tool durations stay accurate.
- `messagePer: 'run'` keeps one streamed message open for the whole run instead of one per step.

```ts
channels: {
  adapters: {
    slack: {
      adapter: createSlackAdapter(),
      toolDisplay: myToolDisplay,
      streaming: { groupTasks: 'plan', holdToolsUntilText: true, messagePer: 'run' },
    },
  },
}
```
