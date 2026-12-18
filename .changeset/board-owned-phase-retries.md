---
'@mastra/factory': minor
---

The workflow board engine now decides whether a failed phase run runs again: up to 5 attempts, waiting 1, 2, 4, then 8 seconds (doubling up to a minute) between them. The dispatcher starts each attempt when the card says so. The dispatcher board engine keeps its own retries. When a run Factory started on a session ended in error after its kickoff landed, the next attempt continues that session's work instead of sending the phase's skill again.

**Breaking for hosts that run phase agents themselves (`executePhaseKickoff`)**

- Removed `FactoryDecisionDispatcher.hostedRunEnded`, `handOffPendingStart` and `endHostedPendingStart` from work-items storage, and the `hostedRunStates` option of `BoardLiveStateRoutes`.
- A kickoff is settled once `executePhaseKickoff` returns. Report the run's end to the board engine instead: `applyPhaseOutcome` (or `runEnded`) when it completes, `runStopped` when a person stopped it, and `runFailed` with `startAgain` when it failed. The engine opens the kickoff again when the phase runs again, and each attempt after the first arrives with `resume: true`.
- A dispatcher with `executePhaseKickoff` now needs a board engine that implements `runFailed`, such as the workflow board engine.
- The run queue counts a host's runs from their cards' board runs: pass `boardEngine` to `BoardLiveStateRoutes`.

Before:

```ts
await dispatcher.hostedRunEnded({ orgId, factoryProjectId, bindingId, attempt, result: 'failed' });
```

After:

```ts
await boardEngine.runFailed(seat, {
  code: 'run_failed',
  attempt,
  terminal: false,
  decisionId: runKey,
  runKey,
  startAgain: { bindingId },
});
```
