---
'@mastra/playground-ui': patch
---

Fixed the Factory card stage bar starting or stopping work on a card after a single click. The arrows beside the stage name look like links to view a phase, so a stray click could start a run or stop one. A move into a phase where Factory works on the card, or into a phase that ends the card, now opens a dialog that names both phases and says what the move does. The card moves only after you confirm. Moves that just park the card in a waiting phase still happen right away. Hosts choose which phases need confirmation by setting `confirmMove` on a `CardStagePhase`.

Fixes #32302
