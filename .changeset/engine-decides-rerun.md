---
'@mastra/factory': minor
---

The board engine now decides whether a phase is run again when its agent stopped without saying how the phase ended. Before, the dispatcher decided and told the engine.

Both built-in engines do this, so there is nothing to change unless you wrote your own. A custom engine, or one that wraps a built-in engine, needs two new members. Without them its phases are never run again:

```ts
const engine: FactoryBoardEngine = {
  // ...
  // Called before a run of a card's phase starts.
  runStarted: async run => inner.runStarted?.(run),
  // Called when that run completed without an outcome: 'finished', 'run_again' or 'give_up'.
  runEndedWithoutOutcome: async run => (await inner.runEndedWithoutOutcome?.(run)) ?? 'finished',
};
```

`runEnded` no longer receives `runsAgain`.

Also fixed a card asking for attention half an hour after its second run had done the work.
