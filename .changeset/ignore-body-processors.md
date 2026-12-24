---
'@mastra/ai-sdk': patch
'@mastra/server': patch
---

Fixed a request body being able to turn off an agent's guardrails. `chatRoute()`, `handleChatStream()`, the agent routes such as `/api/agents/:agentId/stream` and the workflow builder stream route now ignore `inputProcessors`, `outputProcessors` and `errorProcessors` sent by the client. The workflow builder route also ignores `tools` and `actor`. Before, sending `"inputProcessors": []` replaced the processors configured on the agent. If you pass processors in the `params` of `handleChatStream()`, move them to the agent or to `defaultOptions`.
