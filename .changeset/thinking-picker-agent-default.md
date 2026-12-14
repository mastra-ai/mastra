---
'@mastra/playground-ui': patch
---

When neither the session nor the person picked a thinking level, the thinking picker shows "Default (Agent default)" instead of a level that was never sent. `ThinkingLevelRamp` takes an `unsetLabel` for this: the ramp names what runs and its slider stays enabled.
