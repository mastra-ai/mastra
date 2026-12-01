---
'@mastra/playground-ui': minor
---

The Factory board editor now lets an admin pick which agent works a phase. A working phase's panel shows an Agent select above the skill once the project lists more than one agent. Picking the default agent stores no agent on the phase, and picking another stores it in `runner.agentId` with the next board save. A phase on an agent the project no longer lists keeps that agent in the select, marked "Not found", until the admin picks another. Projects with one agent see the panel as before.

`PhaseSettingsPanel` takes the catalog's agents in a new optional `agents` prop:

```tsx
const { data: agents } = useBoardAgents(factoryId);

<PhaseSettingsPanel {...props} agents={agents} />;
```
