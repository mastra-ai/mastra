---
'@mastra/playground-ui': patch
---

A Factory card whose phase run the board stopped retrying now shows the reason the board gave up, or "Factory stopped retrying this run" when it recorded none, instead of "Agent run interrupted". Its Retry runs the phase again, also on a card whose failed run had a Retry of its own, and reads "Run this phase again" to screen readers.
