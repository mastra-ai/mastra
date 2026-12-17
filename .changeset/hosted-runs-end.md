---
'@mastra/factory': patch
---

Fixed cards that stayed in progress when the host ran a phase agent itself and the agent stopped without saying how the phase ended. The phase now runs once more, and if that run also says nothing the card asks for attention. Runs in Factory's own sessions already worked this way.

A host turns this on by keeping the `cardAtStart` that `executePhaseKickoff` now receives, and passing it back when the run ends:

```ts
await dispatcher.hostedRunEnded({
  orgId,
  factoryProjectId,
  bindingId,
  attempt,
  result: 'completed',
  cardAtStart,
});
```

The message an agent gets when its phase is run again no longer says that its worker stopped, which was often untrue.
