---
'mastra': minor
---

Added `mastra agents team` to show a project's agent team: its guidance, its agents, and the groups their connection allowlists form. Pass `--agent <id>` to see one agent's group, who it can reach and who can reach it. Also added `mastra agents relationship get|list|set|clear` to read and manage the notes agents keep about each other, and `mastra agents guidance get|set` to manage the team guidance.

```bash
mastra agents team
mastra agents team --agent triage
mastra agents relationship get triage billing
mastra agents relationship list triage
mastra agents relationship set triage billing --note "Hand refund questions to Billing."
mastra agents guidance set --file guidance.md
```
