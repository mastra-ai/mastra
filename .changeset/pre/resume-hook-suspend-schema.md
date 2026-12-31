---
'@mastra/core': patch
---

Fixed `resumeStream()` and `resumeGenerate()` validating against the tool's `resumeSchema` when the run was suspended with a different schema, for example by an `afterToolCall` hook calling `suspend(payload, { resumeSchema })`. Resume data is now checked against the schema the suspension advertised, so a valid reply to the hook's question is accepted and an invalid one is rejected with the run still suspended. `listSuspendedRuns()` tool calls now include that `resumeSchema`.
