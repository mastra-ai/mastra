---
'@mastra/platform': minor
---

Added `project.agentTeams` to read a project's agent teams and set the relationship notes agents keep about each other and the project guidance every agent sees.

```ts
import { MastraProject } from '@mastra/platform';

const project = new MastraProject();
const { teams, guidance } = await project.agentTeams.get();
await project.agentTeams.setRelationshipNote('triage', 'billing', 'Hand refund questions to Billing.');
await project.agentTeams.setGuidance('Escalate outages to on-call.');
```
