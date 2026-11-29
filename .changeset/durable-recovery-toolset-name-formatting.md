---
'@mastra/core': patch
---

Fixed durable agents rejecting call-time `toolsets` tools whose names are reformatted for execution. Tool names containing characters outside `[a-zA-Z0-9_-]` — for example `tickets.lookup-ticket` — are renamed when tools are offered to the model, but a resumed run compared the persisted raw names against those renamed execution keys and failed with `DURABLE_AGENT_TOOLSETS_UNAVAILABLE`, even when the tool was registered on the worker. Recovery now compares against the same canonical name used at execution time, in both the fresh-worker rebuild and the cross-process rebuild.

Persisted toolset names and the error diagnostic stay raw, so existing snapshots keep working and a tool genuinely missing from the worker still fails loudly.

Fixes #31272.
