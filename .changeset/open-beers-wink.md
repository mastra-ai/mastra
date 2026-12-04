---
'@mastra/playground-ui': patch
---

Fixed the trace panel showing **Success** for a run that a guardrail blocked or that stopped on a limit, and hiding why. The status badge now shows the run's recorded outcome (Blocked, Limit, Abort…), `TracePanel.RootError` names the stop reason above the spans with a link to the run, and a span's Details tab now starts with why it failed or stopped instead of leaving it in Output.
