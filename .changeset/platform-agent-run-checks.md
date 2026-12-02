---
'@mastra/platform': patch
---

Fixed how `PlatformAgent` runs handle several options:

- `(await agent.stream(prompt, { structuredOutput })).object` now resolves to the object instead of `undefined`.
- A `PlatformAgent` registered in a Mastra server with fine-grained authorization now checks the caller's `agents:execute` permission before the run is sent to the Platform.
- `requireToolApproval` now throws, instead of being ignored and letting tools run without approval.
- `onError` is now called when a run fails on the Platform.
