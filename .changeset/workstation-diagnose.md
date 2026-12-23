---
'@mastra/workstation': minor
---

Diagnose failures from the Workstation. On a failed trace in Traces, `f` (or a click on `f diagnose`) opens the Workstation thread with a diagnosis prompt for Operator, naming the trace by id only; Enter sends it, and a draft you had comes back afterwards. Fleet marks agents with failed runs in the last 24 hours (`N failed`), and `f` does the same for them. Operator answers from read-only diagnosis tools, so nothing asks for approval: it names the failing span, its error, the slow spans, model usage, error logs and scores, and can compare a failing run with a passing one.
