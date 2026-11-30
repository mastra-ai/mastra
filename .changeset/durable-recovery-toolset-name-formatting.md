---
'@mastra/core': patch
---

Fixed durable agents failing to resume a call-time `toolsets` tool whose name is reformatted for execution. Tool names containing characters outside `[a-zA-Z0-9_-]` — for example `tickets.lookup-ticket` — are renamed when tools are offered to the model, but a resumed run compared the persisted raw names against those renamed execution keys and failed with `DURABLE_AGENT_TOOLSETS_UNAVAILABLE`, even when the tool was registered on the worker. Recovery now identifies the tool by the raw name it was registered under, recorded before formatting, in both the fresh-worker rebuild and the cross-process rebuild.

Because formatting is many-to-one (`tickets.lookup-ticket` and `tickets/lookup-ticket` both become `tickets_lookup-ticket`), this also keeps a mismatched tool from standing in for the persisted one: a resumed run accepts the exact registered tool and still rejects one that merely formats to the same key. Persisted toolset names and the error diagnostic stay raw, so existing snapshots keep working and a tool genuinely missing from the worker still fails loudly.

Fixes #31272.
