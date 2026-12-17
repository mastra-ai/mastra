---
'@mastra/factory': minor
---

Factory now runs boards on the workflow board engine by default. Each card gets a durable board run that records its run state, gives a running card a deadline, and flags a card that needs attention. The dispatcher board engine is deprecated and logs a warning once per process when a Factory picks it.

**What changes when you upgrade**

- On first boot, Factory takes every open card on in the state it's in: queued and retrying runs, kickoffs waiting to start again, and plans waiting for approval keep going.
- A person's move answers `202` with an `inputId`, and its verdict follows on the project's feed events. A move into a phase that starts a run stops the card's running phase first (waiting up to two minutes) instead of being refused with `card_busy`.
- A phase run still going after 6 hours is stopped and its card flagged. A probe still going after 30 minutes gets one more 6-hour window first, and a run whose next attempt is still queued is checked again later instead. Change these limits with `createWorkflowBoardEngine({ deadlines: { runningMs, probingMs } })`. A flagged card records the audit action `factory.work_item.needs_attention`.

**Keep the dispatcher engine for now**

```ts
import { MastraFactory, createDispatcherBoardEngine } from '@mastra/factory';

new MastraFactory({
  storage,
  boardEngine: createDispatcherBoardEngine, // deprecated
});
```

In the Factory web server, set `FACTORY_BOARD_ENGINE=dispatcher`; unset now means `workflow`. Switching either way keeps every card's stage, queued runs and approvals.
