---
'@mastra/playground-ui': minor
---

A Factory board now shows which agent works a phase when it is not Factory's own code agent. Hover a phase's header and its card lists the agent above the skill. The header marks the phase as run by an agent even when it has no skill, and its screen-reader label names the agent ("Answering runs on Support."). Phases on the default agent look as before.

`BoardPhaseSetupCard` takes the catalog's agents in a new optional `agents` prop:

```tsx
const { data: agents } = useBoardAgents(factoryId);

<BoardPhaseSetupCard {...props} agents={agents} />;
```
