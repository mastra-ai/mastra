---
'@mastra/core': patch
---

A message sent to a thread right after an evented agent run answered is no longer lost. When a chat subscribed to the thread again before the server that ran the run had announced its end, the replayed history made the finished run look active again, so the next message was handed to that run, reported as accepted, and never answered. A run that already ended in this process is now still shown to new subscribers but no longer takes new messages, so the message starts its own run.
