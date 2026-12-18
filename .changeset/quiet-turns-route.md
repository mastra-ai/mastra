---
'@mastra/core': patch
---

Extended the internal, still disabled admission path for durable and evented agents. With it enabled, a message sent to a server that never saw the conversation's running reply now reaches that reply instead of being treated as idle (#31495), a reply waiting on a tool's question keeps the conversation until it is answered or cancelled, and a run's end keeps its saved state when the conversation could not be released, so the release is retried.
