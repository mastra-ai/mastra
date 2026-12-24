---
'@mastra/core': patch
---

Fixed stopping a thread just after another message was sent to it. When a durable agent's reply was running on one server and a new turn had just started on another, a stop could end the new turn and leave the running reply going. The stop now ends the running reply, and the new turn runs after it.
