---
'@mastra/playground-ui': patch
---

The agent chat and the Factory session chat now send the browser's time zone with each message, so an agent with a `TimeSignalProvider` shows the user's local time. The zone is not sent when the browser can't tell it, or when the chat uses the legacy stream route.
