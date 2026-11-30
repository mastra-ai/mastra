---
'@mastra/playground-ui': patch
---

`ManagedAgentSessionProvider` takes `beforeFirstSend`, which runs before the message that creates a thread, so a host can tie the new thread to a board card first.
