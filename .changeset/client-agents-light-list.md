---
'@mastra/client-js': minor
---

Added a `fields` argument to `MastraClient.listAgents()`: pass `'summary'` to receive `AgentSummaryItem` entries (the agent's id, name, description and metadata) instead of full `GetAgentResponse` entries. The `partial` argument and a call without arguments are unchanged.
