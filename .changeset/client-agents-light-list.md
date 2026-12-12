---
'@mastra/client-js': minor
---

`MastraClient.listAgents(requestContext, true)` is now typed as the light list it receives: a record of entries carrying an agent's id, name, description and metadata, exported as `GetAgentsListResponseItem`. The call without `partial` still answers the full `GetAgentResponse` entries.
