---
'@mastra/core': patch
---

Fixed agent runs aborting with "A mixed generated-message batch must preserve same-thread tuple order" when Observational Memory temporal-gap markers are enabled and the agent takes more than one step. Draining input and response messages from a `MessageList` now returns them in the same order as reading them, so a gap marker saves before the user message it precedes.
