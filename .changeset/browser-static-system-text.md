---
'@mastra/core': patch
---

Fixed the browser context breaking the prompt cache after every restart. The browser system message used to include the browser session ID, which changes each time the process starts, so the next request sent different system text and the provider cache after it was lost. When the agent runs in a memory thread, the session ID (and, for CLI providers, the CDP WebSocket URL) now appears in the `<state type="browser">` update instead, which changes only when the browser does. Agents without memory, and calls that name no thread, keep both in the system message.
