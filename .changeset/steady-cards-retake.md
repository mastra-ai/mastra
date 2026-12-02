---
'@mastra/factory': minor
---

Adoption onto the workflow board engine now matches the state cards are really in, across restarts, rolling deploys and switches back to the default engine. Factory checks open cards again every five minutes and takes on any card its run doesn't hold on its board and in its phase. After a stretch on the default engine it takes every open card on afresh, while a deployment already on the workflow engine keeps its cards' records when it upgrades. A card is adopted by its own phase's run, keeps the moves and run ends its run already heard, and one project's unreadable cards no longer stop the others. A walk that adopts nothing costs two queries.

```ts
import { MastraFactory, createWorkflowBoardEngine } from '@mastra/factory';

// Switching back and forth is safe: each switch to this engine takes open cards on afresh.
const factory = new MastraFactory({ storage, boardEngine: createWorkflowBoardEngine });
```

A custom engine can let the walk skip cards it holds through the new optional `holdsWhereTheyAre()` member, and reads whether a card's session holds a run parked on a person's answer through `context.runs.parked({ ...card, role })`, where `role` is the session context of the card's phase.
