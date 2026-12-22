---
'@mastra/platform': minor
---

Added `project.agentTeam` to read a project's agent team and manage it. A project has one team, and its guidance applies to the whole team. `get()` returns the guidance, every agent (managed agents with their connections and settings), and the groups of agents that can reach each other. You can also set the notes agents keep about each other and the team guidance.

```ts
import { MastraProject } from '@mastra/platform';

const project = new MastraProject();
const { guidance, agents, components } = await project.agentTeam.get();
await project.agentTeam.setRelationshipNote('triage', 'billing', 'Hand refund questions to Billing.');
await project.agentTeam.setGuidance('Escalate outages to on-call.');
```
