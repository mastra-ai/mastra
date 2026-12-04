---
'@mastra/core': patch
---

Added `setSettingsOn` to a session's thread. It saves several thread settings in one write, so they all land or none do. Unlike `setSettingOn`, it rejects when storage rejects the write. Set a value to `undefined` to delete that setting.

```ts
await session.thread.setSettingsOn({
  threadId,
  settings: { modelSelection: { kind: 'pack', packId: 'review' }, modelFallback: undefined },
});
```
