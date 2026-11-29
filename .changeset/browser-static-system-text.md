---
'@mastra/core': patch
---

Fixed the browser context breaking the prompt cache after every restart. The browser system message used to include the browser session ID, which changes each time the process starts, so the next request sent different system text and the provider cache after it was lost. Agents with memory now get the session ID (and, for CLI providers, the CDP WebSocket URL) in the `<state type="browser">` update instead, which changes only when the browser does. Agents without memory keep both in the system message.
