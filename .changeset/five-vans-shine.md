---
'@mastra/playground-ui': minor
---

The Factory board editor now shows which agent works a phase and lets an admin pick another. A working phase's panel has an Agent select above the skill. A project that lists one agent sees that agent in the select, and one that lists several can pick among them. Picking the default agent stores no agent on the phase, and picking another stores it in `runner.agentId` with the next board save. A phase on an agent the project no longer lists keeps that agent in the select, marked "Not found", until the admin picks another. Until the project's agents load, the select shows what the phase stores: the agent's id, or "Default agent" when it stores none.

`PhaseSettingsPanel` takes the catalog's agents in a new optional `agents` prop:

```tsx
const { data: agents } = useBoardAgents(factoryId);

<PhaseSettingsPanel {...props} agents={agents} />;
```
