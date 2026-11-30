---
'@mastra/server': minor
'@mastra/client-js': minor
'@mastra/react': minor
'@mastra/playground-ui': minor
---

Added thread goal routes (`GET/PUT/PATCH/DELETE /agents/:agentId/threads/:threadId/objective`), matching client methods (`agent.getObjective`, `setObjective`, `updateObjective`, `clearObjective`) and the `useAgentObjective` / `useAgentObjectiveActions` hooks. Managed-agent sessions in the Factory session view can now set, pause, resume and clear a goal, and show each goal evaluation.
