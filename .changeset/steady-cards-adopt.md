---
'@mastra/factory': minor
---

An existing Factory can switch to the workflow board engine without losing its open cards. On boot with `createWorkflowBoardEngine`, Factory gives every open card no board run holds a run of its own, at the card's board and phase and in the state it is in: `running` when its phase run is queued, waiting to retry or going, `awaiting_approval` when its plan waits on a person, `awaiting_start` when its run waits for a Start or none is queued, `resting` in a resting phase. Adoption runs in the background, only reads the card's decisions and sessions, and leaves alone a card its run already records on its board and in its phase, so a second boot takes on only cards the first one couldn't. Factory checks open cards again every five minutes, and after a stretch on the default engine takes every open card on afresh. A deployment already on the workflow engine keeps its cards' records when it upgrades.

```ts
import { MastraFactory, createWorkflowBoardEngine } from '@mastra/factory';

// Cards filed under the default engine carry on under this one.
const factory = new MastraFactory({ storage, boardEngine: createWorkflowBoardEngine });

// GET /web/factory/projects/:id/work-items/:workItemId/run-state, for a card adopted mid-run:
// { "runState": { "state": "running", "phase": "execute", "probes": 0, "deadlineAt": 1767225600000 } }
```

A custom engine can take cards on through the new optional `adopt(card)` member, let the walk skip cards it holds through `holdsWhereTheyAre()`, and read whether a card's session holds a run parked on a person's answer through `context.runs.parked({ ...card, role })`, where `role` is the session context of the card's phase.
