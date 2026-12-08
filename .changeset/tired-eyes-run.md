---
'@mastra/core': minor
---

Fixed a run answering with two models after the session's model was switched while the run was in progress. With several servers running an `AgentController` agent on the evented engine, the server that started the run kept its model, while a server that ran a later step, or resumed the run after a tool approval, used the newly selected one.

A model switch now applies from the next run. `session.model.switch()` works as before, and `requestContext.get('controller').session.modelId` is the model selected when the run started, for the whole run and on every server.

Added `runPins` to the controller request context for values a host resolves once per run, such as a fallback route. A server that runs a later step of the run, or resumes it, reads back what was set while the run was prepared. Values must be JSON-serializable.

```ts
const agent = new Agent({
  // ...
  model: ({ requestContext }) => {
    const controller = requestContext.get('controller');
    // `get` returns `unknown`: narrow it to what this function stored.
    let route = controller.runPins?.get('route') as string[] | undefined;
    if (!route) {
      route = resolveRoute(controller.session.modelId);
      controller.runPins?.set('route', route);
    }
    return modelFor(route);
  },
});
```
