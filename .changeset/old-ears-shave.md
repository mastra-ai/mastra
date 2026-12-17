---
'@mastra/react': patch
---

Factory boards now offer Retry on every phase run the board stopped retrying, including runs that failed in a way the board never retries on its own. `useBoardContent` passes the reason the board gave up through `attentionReasons`, so the card can say why. `interruptedPhases` keeps its shape.
