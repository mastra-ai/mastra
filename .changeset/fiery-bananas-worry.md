---
'@mastra/core': minor
---

Fixed tool hooks reading default session state on evented agent runs. When a durable step rebuilds an `AgentController` session, `beforeToolCall` and `afterToolCall` only saw `initialState`, so state the app set after `createSession()` was missing.

`onSessionCreated` now accepts `workerRestore: true`. The listener then also runs for a rebuilt session, so the app can restore that state from storage before the step reads it. Listeners receive `{ restored }` as a second argument, which is `true` for a rebuilt session.

```ts
controller.onSessionCreated(
  async (session, { restored }) => {
    // `restored` is true when a durable step rebuilt the session.
    const project = await loadProject(session.identity.getId());
    if (project) await session.state.set({ projectId: project.id });
  },
  { blocking: true, workerRestore: true },
);
```
