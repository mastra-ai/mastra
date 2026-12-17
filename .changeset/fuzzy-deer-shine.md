---
'@mastra/factory': minor
'@mastra/code-sdk': patch
---

**Breaking:** The workflow board now decides whether a failed phase run goes again, and starts it again resumed, instead of the dispatcher. It applies the retry policy (up to five attempts, two for a run that ended without an outcome, none for a failure no retry fixes), counts the attempt on the card's run, and calls `context.runs.restart()` to start the next one after its backoff. A Factory session's next attempt continues the failed run's work rather than sending the skill again from scratch.

`FactoryDecisionDispatcher.hostedRunEnded()` is removed. A host that runs phase agents itself (`executePhaseKickoff`) now reports a run's end straight to the board engine, which needs `ownsRunRetries`, as the workflow board engine has. The dispatcher refuses `executePhaseKickoff` on an engine without it.

Before:

```typescript
const ended = await dispatcher.hostedRunEnded({ orgId, factoryProjectId, bindingId, attempt, result: 'failed' });
if (ended) {
  await boardEngine.runFailed(card, {
    code: 'run_failed',
    attempt: ended.attempt,
    terminal: ended.terminal,
    decisionId,
    runKey,
  });
}
```

After:

```typescript
// decisionId and runKey are the kickoff's key. The board decides whether another attempt follows.
await boardEngine.runFailed(card, {
  code: 'run_failed',
  attempt,
  terminal: false,
  decisionId: kickoffKey,
  runKey: kickoffKey,
});
// A run that completed or was stopped:
await boardEngine.runEnded(binding);
await boardEngine.runStopped(stop, by);
```
