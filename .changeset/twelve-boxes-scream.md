---
'@mastra/factory': minor
---

Factory now runs boards on the workflow board engine by default. Each card gets a durable board run that records its run state, gives a running card a deadline, and flags a card that needs attention. The dispatcher board engine is deprecated and logs a warning once per process when a Factory picks it.

**What changes when you upgrade**

- On first boot, Factory takes every open card on in the state it's in: queued and retrying runs, kickoffs waiting to start again, and plans waiting for approval keep going.
- A person's move within the card's board that passes the revision and edge checks answers `202` with an `inputId`, and its verdict follows on the project's feed events. Other moves are answered at once, as before. A move into a phase that starts a run stops the card's running phase first (waiting up to two minutes). It's still refused with `card_busy` when another process holds the run, the person may not drive its session, or the run doesn't end in time.
- A `running` card gets a 6-hour deadline (30 minutes for a probe, which gets one more 6-hour window). Past it, the sweep asks what happened: a run whose end was lost moves the card by its outcome or flags it. A run the dispatcher is still starting, watching or retrying is left to it, and so is a run another process holds. Change these limits with `createWorkflowBoardEngine({ deadlines: { runningMs, probingMs } })`. A flagged card records the audit action `factory.work_item.needs_attention`.

**Keep the dispatcher engine for now**

```ts
import { MastraFactory, createDispatcherBoardEngine } from '@mastra/factory';

new MastraFactory({
  storage,
  boardEngine: createDispatcherBoardEngine, // deprecated
});
```

In the Factory web server, set `FACTORY_BOARD_ENGINE=dispatcher`; unset now means `workflow`. Switching either way keeps every card's stage, queued runs and approvals.
