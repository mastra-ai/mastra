---
'@mastra/factory': minor
---

Hosts that start phase runs through `executePhaseKickoff` now keep the kickoff open as `running` until they report the run's end with `dispatcher.hostedRunEnded`. A failed run is started again with the dispatcher's usual backoff and attempt count, and `executePhaseKickoff` receives `resume: true` so the host can continue the earlier attempt's work instead of starting over.

```ts
const dispatcher = new FactoryDecisionDispatcher({
  // ...
  executePhaseKickoff: async ({ record, resume }) => {
    // Keep record.attempts with the run; it is the attempt to report.
    return startRun({ bindingId: record.bindingId, attempt: record.attempts, resume });
  },
});

// When the run ends, whichever process sees it:
const ended = await dispatcher.hostedRunEnded({ orgId, factoryProjectId, bindingId, attempt, result });
// result 'completed' or 'stopped': settles the kickoff; do not call runFailed.
// result 'failed': ended is { attempt, terminal }; pass it to boardEngine.runFailed.
//   terminal false means the dispatcher will resume the run.
// ended is null when there is nothing to report (already reported, older attempt, or the card moved on).
```

The report may arrive before `executePhaseKickoff` returns. The deadline sweep leaves a card to the dispatcher while its hosted run is waiting to retry, or running for less than the running deadline; a run whose end is never reported is flagged once that deadline passes.
