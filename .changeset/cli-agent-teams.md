---
'mastra': minor
---

Added `mastra agents teams` to list a project's agent teams, `mastra agents relationship set|clear` to manage the notes agents keep about each other, and `mastra agents guidance get|set` to manage project guidance.

```bash
mastra agents teams
mastra agents relationship set triage billing --note "Hand refund questions to Billing."
mastra agents guidance set --file guidance.md
```
