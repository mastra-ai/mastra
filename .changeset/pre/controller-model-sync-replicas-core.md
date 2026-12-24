---
'@mastra/core': patch
---

Fixed stale models on `AgentController` sessions when several servers share storage. `getSession()` and `createSession()` now pick up a model switch made on another server.

`setThreadModel()` also accepts `thinkingLevel` and `metadata`, so you can save a full model selection on a thread that has no live session:

```ts
await controller.setThreadModel({
  resourceId,
  threadId,
  modelId: 'openai/gpt-5.5',
  thinkingLevel: 'high',
  metadata: { source: 'settings' },
});
```

Fixes [#33154](https://github.com/mastra-ai/mastra/issues/33154).
