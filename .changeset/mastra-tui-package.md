---
'@mastra/tui': minor
---

Added `@mastra/tui`, a terminal chat UI for any Mastra agent. Pass a local `Agent` or a `PlatformAgent` to `renderTUI({ agent, resourceId, threadId })` to chat, queue messages, abort runs, and approve or decline tool calls. Clients on the same thread see each other's activity live. Run `mastra-tui` to sign in to Mastra Platform, pick or create a project and agent, and start chatting.
