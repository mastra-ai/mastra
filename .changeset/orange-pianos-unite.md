---
'@mastra/core': patch
---

Fixed tool calls and other output parts going missing from saved messages on durable and evented agents. When an output processor such as the channel thread link or batching processor held back a part and streamed it right after its own replacement, users saw the part in the stream but it was not saved. A tool call could then be replayed to the model with empty arguments in a later step. These parts are now saved, as on the regular agent.
