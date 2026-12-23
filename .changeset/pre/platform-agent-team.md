---
'@mastra/platform': minor
---

Added `project.agentTeam` to read a project's agent team and manage it. A project has one team, and its guidance applies to the whole team. `get()` returns the guidance, every agent (managed agents with their connections and settings), and the groups of agents that can reach each other. You can also read and set the notes agents keep about each other with `getRelationshipNote()`, `listRelationshipNotes()` and `setRelationshipNote()`, and set the team guidance.

```ts
import { MastraProject } from '@mastra/platform';

const project = new MastraProject();
const { guidance, agents, components } = await project.agentTeam.get();
const { own, about } = await project.agentTeam.listRelationshipNotes('triage');
await project.agentTeam.setRelationshipNote('triage', 'billing', 'Hand refund questions to Billing.');
await project.agentTeam.setGuidance('Escalate outages to on-call.');
```
