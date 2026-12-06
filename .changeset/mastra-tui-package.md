---
'@mastra/tui': minor
---

Added `@mastra/tui`, the terminal surface for Mastra agents, built on `@mastra/surface-engine`. Pass a local `Agent` or a `PlatformAgent` to `renderTUI({ agent, resourceId, threadId })` to chat, queue messages, abort runs, and approve or decline tool calls. Clients on the same thread see each other's activity live. Run `mastra-tui` to sign in to Mastra Platform, pick or create a project and agent, and start chatting. Opening an agent resumes your last conversation; send `/threads` to pick another or `/new` to start fresh.
