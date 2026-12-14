---
'@mastra/react': patch
---

Fixed `useChat` showing the chat as idle right after you approve or decline a tool call while subscribed to a thread. `isRunning` and `activeRunId` now stay set until the resumed run finishes, including after a server restart when the run sends no new start event ([#32954](https://github.com/mastra-ai/mastra/issues/32954)).
