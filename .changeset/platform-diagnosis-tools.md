---
'@mastra/platform': minor
---

Operator, the Workstation assistant, can diagnose failing agents from observability data. Three read-only tools return structured evidence for the model to explain:

- `list_failing_runs` lists failed runs, optionally for one managed agent or deploy environment and within the last `withinHours`, and with `scoreBelow` the runs a scorer rated under that value.
- `inspect_failure` reads one trace. It follows failed spans down from the root to the span the failure leads to, so a deeper failure the run went on past isn't blamed, and lists that span first, then the failures off that path, then the failed spans above it that repeat its error, each with its error, path, input and neighboring tool calls. It adds the slowest working spans, model usage, error and warning logs, scores and a one-line finding.
- `compare_runs` sets a failing run against a passing one of the same agent and reports the first step where they part and the models each used.

Results are capped however large the trace. `redactForModel` now also masks, inside text, secret-named members of serialized JSON (string, number, object or array values, including ones cut short by an error preview or escaped inside another string), credential headers such as `Authorization:` and `Cookie:`, credential-shaped `Bearer`/`Basic`/`Token` values and credential query parameters, since log lines and errors reach the model; it leaves prose like "Basic read-only access" and usage counts such as `inputTokens` alone, and cuts off nesting too deep to describe. Because the model reads instructions masked and cut at 2000 characters, `read_agent_config` marks such instructions `instructionsEditable: false`, `update_agent_config` refuses to rewrite them, and it refuses new instructions carrying the `[redacted]` marker; the person edits those in the configuration editor.

`PlatformObservability.listScores()` reads the project's scores, filtered by trace, scorer, entity name or time:

```ts
const observability = await project.getObservability();
const { items } = await observability.listScores({ traceId: 'trace-123', perPage: 20 });
```
