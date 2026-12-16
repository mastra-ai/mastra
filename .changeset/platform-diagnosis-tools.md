---
'@mastra/platform': minor
---

Operator, the Workstation assistant, can diagnose failing agents from observability data. Three read-only tools return structured evidence for the model to explain:

- `list_failing_runs` lists failed runs, optionally for one managed agent or deploy environment and within the last `withinHours`, and with `scoreBelow` the runs a scorer rated under that value.
- `inspect_failure` reads one trace. It follows failed spans down from the root to the span the failure leads to, so a deeper failure the run went on past isn't blamed, and returns that span and the other failed spans with their errors, paths, inputs and neighboring tool calls, the slowest working spans, model usage, error and warning logs, scores, and a one-line finding.
- `compare_runs` sets a failing run against a passing one of the same agent and reports the first step where they part and the models each used.

Results are capped however large the trace. `redactForModel` now also masks auth header values and credential query parameters inside text, since log lines and errors reach the model, and cuts off nesting too deep to describe.

`PlatformObservability.listScores()` reads the project's scores, filtered by trace, scorer, entity name or time:

```ts
const observability = await project.getObservability();
const { items } = await observability.listScores({ traceId: 'trace-123', perPage: 20 });
```
