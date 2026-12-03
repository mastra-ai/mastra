---
'@mastra/core': patch
---

Fixed `stream({ untilIdle: true })` and `resumeStream({ untilIdle: true })` reading the agent's dynamic `defaultOptions` one extra time on each call. The deprecated `streamUntilIdle()` and `resumeStreamUntilIdle()` now call `stream()` and `resumeStream()` with `untilIdle`, so they behave the same as the options that replace them.

Fixed `resumeStream({ untilIdle: true })` treating `scopes` and `returnScorerData` from the agent's `defaultOptions` as if the resume call passed them. A suspended run now keeps the scopes and scorer setting it started with, as a plain `resumeStream()` does, instead of failing with `AGENT_SCOPES_CONFLICT` or returning scoring data the run did not ask for.
