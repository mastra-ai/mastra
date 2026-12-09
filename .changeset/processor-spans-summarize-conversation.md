---
'@mastra/core': patch
'@mastra/observability': patch
'@mastra/playground-ui': patch
---

Fixed traces growing to tens of megabytes per run because every processor span recorded the whole conversation as its input. Processor spans now record a small summary instead — message count, roles, and a short preview of the latest message — while the full conversation stays on the model step that sent it. Processor outputs still record messages when a processor changes them, and Studio shows the summary as a "Conversation" field. Spans stored by earlier versions still display as before.

```json
// processor span input, before
{ "messages": [/* the whole conversation */], "systemMessages": [/* ... */] }
// after
{ "messageSummary": { "count": 42, "roles": ["user", "assistant", "tool"], "latest": "What is the weather?" } }
```

The Mastra platform exporter also no longer re-sends a batch the collector rejected with a non-transient 4xx (for example 413 for an oversized batch), which previously multiplied upload traffic on exactly the batches that failed.
