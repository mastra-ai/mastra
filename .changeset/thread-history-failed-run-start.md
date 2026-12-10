---
'@mastra/core': patch
---

Fixed `subscribeToThread({ withInitialHistory: true })` sometimes sending a `start` chunk before the error when a subscriber reopened a thread whose last run failed. Saved history already shows that run, so the subscriber now gets the history, the error and the run outcome, as intended.
