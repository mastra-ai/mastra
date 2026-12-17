---
'@mastra/core': patch
---

Fixed until-idle runs reading `defaultOptions` more than once per turn. `stream({ untilIdle })`, `streamUntilIdle()`, `resumeStream({ untilIdle })` and `resumeStreamUntilIdle()` now call a `defaultOptions` function once for the first turn on regular, durable and evented agents. Durable and evented agents now read the current `defaultOptions` for each continuation turn, as regular agents already did, instead of reusing the first turn's.
