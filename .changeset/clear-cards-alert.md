---
'@mastra/factory': minor
---

A card on a workflow board shows what its board run is doing. The card's details list its state (resting, waiting to start, running, checking in, waiting for approval, needs attention or finished), phase, probes, failed attempts and last outcome, read from the new `GET /web/factory/projects/:id/work-items/:workItemId/run-state` route, which answers what the board engine's `describe` records:

```ts
const { runState } = await fetch(`/web/factory/projects/${projectId}/work-items/${workItemId}/run-state`).then(r => r.json());
// { state: 'needs_attention', phase: 'build', probes: 0, attempts: 5, failure: 'run_failed', reason: 'Agent run ended in error' }
```

A card whose phase run failed says why on the board instead of the generic failure (a failed move or sync keeps its own message), and its activity shows when and why it needed attention, recorded as the new audit action `factory.work_item.needs_attention`. `runStopped` now also takes who stopped the card (`FactoryStoppedBy`: user id, profile and request origin), which goes on the audit trail only. The default board engine records no run state, so its cards look as before.
