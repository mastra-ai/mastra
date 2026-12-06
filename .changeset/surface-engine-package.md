---
'@mastra/surface-engine': minor
---

Added `@mastra/surface-engine`, the renderer-agnostic core shared by Mastra surfaces (terminal today; desktop and mobile later). It provides `AgentChatSession` for chatting on an agent thread with either a local `Agent` or a `PlatformAgent`, `listAgentThreads` for resuming conversations, and `PlatformAuth` (from `@mastra/surface-engine/platform`) for Mastra Platform sign-in.

`PlatformFlow` drives the Platform journey (sign in, pick or create a project and agent, resume or switch threads) as renderer-free state, so every surface shares the same navigation. `@mastra/surface-engine/platform/testing` provides an in-memory Platform for surface tests.
