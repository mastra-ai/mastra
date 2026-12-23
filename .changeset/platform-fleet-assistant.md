---
'@mastra/platform': minor
---

Added delegation and scheduling to the SDK. Pass `resourceId` to `project.getAssistant()` and the Workstation assistant gets `delegate_task` (posts a task as a new turn in one of the person's threads with an agent) and `signal_agent` (sends a note into an existing thread, waking the agent only when asked); both go through `confirm` first. `agent.conversation.sendSignal()` sends a signal to an agent's thread, and `agent.listMessages()` accepts `orderBy` so the newest messages can be read first. `getAgent()`, `agent.listThreads()` and `agent.listMessages()` take an optional `{ signal }` that cancels the request.
