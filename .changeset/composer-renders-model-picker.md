---
'@mastra/playground-ui': minor
---

The agent chat composer now renders its own model picker, and the notices under it, from model data the app passes as `model` in `AgentChatFeaturesProvider`: providers, the pick, `onValueChange`, the agent's default model, `reset`, and optionally `loading`, `lockedLabel`, `warning` and `notice` (what the picked model's provider needs to run). Without `model`, the composer shows no picker.

The `modelSwitcher` and `modelWarning` slots are deprecated: they still render when `model` is absent. Pass `model` instead.

```tsx
<AgentChatFeaturesProvider
  value={{
    model: {
      providers,
      value: { provider: 'openai', model: 'gpt-5-mini' },
      onValueChange: next => setModel(next),
    },
  }}
>
```
