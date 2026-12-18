---
'@mastra/react': patch
---

Factory boards now offer Retry on every phase run the board stopped retrying, including runs that failed in a way the board never retries on its own, such as missing Git in the workspace. Once the board gave up on a run, Retry runs the phase again instead of retrying the failed decision, so the board counts the new run's attempts from the start. `useBoardContent` passes the reason the board gave up through `attentionReasons`, so the card can say why. `interruptedPhases` keeps its shape.
