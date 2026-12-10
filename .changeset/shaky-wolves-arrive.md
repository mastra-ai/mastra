---
'@mastra/core': patch
---

Fixed `stream({ untilIdle: true })` and `resumeStream({ untilIdle: true })` reading the agent's dynamic `defaultOptions` one extra time on each call. The deprecated `streamUntilIdle()` and `resumeStreamUntilIdle()` now call `stream()` and `resumeStream()` with `untilIdle`, so they behave the same as the options that replace them.

Fixed `resumeStream({ untilIdle: true })` treating `scopes` and `returnScorerData` from the agent's `defaultOptions` as if the resume call passed them. A suspended run now keeps the scopes and scorer setting it started with, as a plain `resumeStream()` does, instead of failing with `AGENT_SCOPES_CONFLICT` or returning scoring data the run did not ask for.

Fixed `stream({ untilIdle: true })` continuations reusing the first turn's `defaultOptions`, such as dynamic `instructions`. Each continuation now reads the agent's current `defaultOptions`, but stays on the thread, resource and scopes the run started with, so it lands on the thread the stream is watching. `resumeStream({ untilIdle: true })` now waits for background tasks on the suspended run's thread and continues there, even after the agent's default thread or `thread:` scope changes.

Fixed an `abortSignal` in the agent's `defaultOptions` not stopping `streamUntilIdle()` continuations. It now stops them, as it already did for `stream({ untilIdle: true })`.
