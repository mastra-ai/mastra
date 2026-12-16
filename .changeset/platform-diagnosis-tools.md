---
'@mastra/platform': minor
---

The Workstation assistant can diagnose failing agents from observability data. Three read-only tools return structured evidence for the model to explain:

- `list_failing_runs` lists failed runs, optionally for one agent or environment, and with `scoreBelow` the runs a scorer rated under that value.
- `inspect_failure` reads one trace: the failing spans (earliest point of failure first) with their errors, paths, inputs and neighbouring spans, the slowest spans, each model call's model and token usage, error and warning logs, scores, and a one-line finding.
- `compare_runs` sets a failing run against a passing one of the same agent and reports the first step where they part and the models each used.

Results are capped however large the trace. `redactForModel` now also masks auth header values and credential query parameters inside text, since log lines and errors reach the model.

`PlatformObservability.listScores()` reads the project's scores, filtered by trace, scorer, entity name or time:

```ts
const observability = await project.getObservability();
const { items } = await observability.listScores({ traceId: 'trace-123', perPage: 20 });
```
