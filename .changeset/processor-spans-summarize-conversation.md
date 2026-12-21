---
'@mastra/core': patch
'@mastra/playground-ui': patch
---

Fixed traces growing to tens of megabytes per run because every processor span recorded the whole conversation as its input. Processor spans now record a small summary instead: message count, roles, and a short preview of the latest message. The full conversation stays on the model step that sent it. Processor outputs still record messages when a processor changes them. When a processor changes the system prompt, its output also records the system prompt it received, so Studio can still show what changed. Studio shows the summary as a "Conversation" field, and spans stored by earlier versions display as before.

```json
// processor span input, before
{ "messages": [/* the whole conversation */], "systemMessages": [/* ... */] }
// after
{ "messageSummary": { "count": 42, "roles": ["user", "assistant", "tool"], "latest": "What is the weather?", "systemCount": 1 } }
```

**Migration:** if you read processor span inputs from an exporter, a custom span processor, or stored traces, update the code that reads these fields:

- `input.messages` and `input.systemMessages` are now `input.messageSummary` (`count`, `roles`, `latest`, `systemCount`, `latestSystem`).
- On LLM request processor spans, `input.prompt` is now `input.promptSummary`, which has the same shape.
- To get the full conversation a processor saw, read the input of the model step span (`MODEL_STEP`) it ran in. The agent run span (`AGENT_RUN`) records only the caller's input, not the remembered history.
- To diff a processor's changes to the system prompt, compare `output.systemMessages` with `output.previousSystemMessages`.
