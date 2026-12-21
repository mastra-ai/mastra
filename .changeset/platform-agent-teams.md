---
'@mastra/platform': minor
'mastra': minor
---

Added agent teams to the platform SDK and CLI. `project.agentTeams` reads a project's agent teams and sets the relationship notes agents keep about each other and the project guidance every agent sees. The CLI adds `mastra agents teams`, `mastra agents relationship set|clear`, and `mastra agents guidance get|set`.

```ts
const project = new MastraProject();
const { teams, guidance } = await project.agentTeams.get();
await project.agentTeams.setRelationshipNote('triage', 'billing', 'Hand refund questions to Billing.');
await project.agentTeams.setGuidance('Escalate outages to on-call.');
```
