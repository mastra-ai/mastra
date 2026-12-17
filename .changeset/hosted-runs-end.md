---
'@mastra/factory': patch
---

Fixed cards that stayed in progress when the host ran a phase agent itself and the agent stopped without saying how the phase ended. The phase now runs once more, and if that run also says nothing the card asks for attention. Runs in Factory's own sessions already worked this way.

A host turns this on by passing back the card revision it was given when the run started:

```ts
await dispatcher.hostedRunEnded({
  orgId,
  factoryProjectId,
  bindingId,
  attempt,
  result: 'completed',
  // `item.revision` from `executePhaseKickoff`
  cardRevision,
});
```

The message an agent gets when its phase is run again no longer says that its worker stopped, which was often untrue.
