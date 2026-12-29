---
"@mastra/inngest": patch
---

Fixed Inngest durable agents finishing a run with the scopes it started with. When a tool narrowed the run's scopes, the finish step picked the agent's `defaultOptions` output processors, and ran output processors, memory saving and callbacks, with scopes the run no longer held. It now uses the scopes the run holds when it finishes, as other durable agents do.
