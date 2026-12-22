---
'@mastra/factory': patch
---

A person's Retry on a Factory phase run that a host runs now continues the session's work. `executePhaseKickoff` gets `resume: true` on the first attempt of a run that re-entered its phase, such as a run started by Retry after the board stopped retrying, so the host continues the work instead of starting the phase over. Before, `resume` was set only from the second attempt.
