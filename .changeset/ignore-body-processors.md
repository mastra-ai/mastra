---
'@mastra/ai-sdk': patch
'@mastra/server': patch
---

Fixed a request body being able to turn off an agent's guardrails. `chatRoute()` and the agent routes, such as `/api/agents/:agentId/stream`, now ignore `inputProcessors`, `outputProcessors` and `errorProcessors` in the body. Before, sending `"inputProcessors": []` replaced the processors configured on the agent. Set processors on the agent or in `defaultOptions` instead.
