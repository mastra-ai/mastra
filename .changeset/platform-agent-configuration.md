---
'@mastra/platform': minor
---

Added ways to edit a managed agent's stored configuration and to manage accounts owned by a user or an agent.

**Agent configuration**: `agent.configuration` reads what the Platform stores for an agent, including instructions kept as ordered blocks that reference shared prompt blocks, and saves only the fields you changed. A save is refused, naming the fields, when someone changed them on the Platform since you read them. `agent.update({ instructions })` now also accepts blocks; after a save the agent runs the Platform's resolved text, and `agent.refreshInstructions()` reloads it if that read failed. When an update is published but reloading the agent fails, `agent.update()` throws `PlatformAgentReloadError` so you know not to send it again.

```ts
const config = await agent.configuration.read();
const { config: saved } = await agent.configuration.update(config, { description: 'Answers billing questions.' });
const models = await agent.configuration.listModels();
```

**User and agent accounts**: `project.getUserConnections()` and `project.getAgentConnections(agentId)` list, connect, reconnect and disconnect the accounts a signed-in user connected for themselves or a managed agent uses as itself. Connecting returns a sign-in link to open in a browser. A project token has no user, so these report that a signed-in user is required.

```ts
const accounts = project.getAgentConnections('agent_123');
const { launchUrl, connectionId } = await accounts.connect('github');
```
