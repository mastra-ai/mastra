---
'@mastra/factory': patch
---

Fixed Factory runs that could keep reporting the same phase outcome in a loop. After a run reports its outcome, the agent is now told the phase is complete and to stop, in every phase. The same report made again by that run no longer changes the card or sends the agent its card again, and a repeat that leaves out the details keeps the ones already reported.
