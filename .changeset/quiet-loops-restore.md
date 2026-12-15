---
'@mastra/core': patch
---

Fixed durable agents skipping the run's stored signals for a turn when the check between turns ran on a different server process. An agent memory function that reads session state from the request context's `controller` no longer fails there, so stored signals are delivered on the next turn.
