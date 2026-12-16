---
'@mastra/inngest': patch
---

Added `runHooks` support to Inngest agents. Hooks set on the agent or on `Mastra` run inside Inngest steps, so they keep firing when another worker continues the run and aren't called again when Inngest replays a step. Runs that exceed their deadline or whose start event can't be sent are reported to `onError`.
