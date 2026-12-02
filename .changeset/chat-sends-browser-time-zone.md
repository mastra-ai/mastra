---
'@mastra/playground-ui': patch
---

The agent chat now sends the browser's time zone with messages sent over thread signals, and the Factory session chat sends it with its messages and queued follow-ups. An agent with a `TimeSignalProvider` then shows the user's local time. The zone is not sent when the browser can't tell it, or when the chat uses the legacy `stream`, `generate` or `network` routes.
