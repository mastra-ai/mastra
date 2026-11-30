---
'@mastra/core': patch
---

Fixed the browser context breaking the prompt cache after every restart. The browser system message used to include the browser session ID, which changes each time the process starts, so the next request sent different system text and the provider cache after it was lost. When the agent runs in a memory thread, the session ID now appears in the `<state type="browser">` update instead, which changes only when the browser does. When the browser closes or loses its session ID, the update says the ID is no longer available. Agents without memory, and calls that name no thread, keep it in the system message. The CDP WebSocket URL of CLI providers stays in the system message, because it can carry credentials and state updates are stored on the thread.
