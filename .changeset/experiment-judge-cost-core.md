---
'@mastra/core': patch
---

Fixed LLM judge calls in experiments not counting toward the experiment. A scorer's judge model calls now carry the experiment id, so metrics filtered by an experiment include what its judges cost.

Traces, logs and metrics filtered by an experiment now also include its scorer runs. Upgrade `mastra`, `@mastra/react` and `@mastra/playground-ui` together with `@mastra/core`: older versions count the judges in the experiment's cost, agent runs and average duration.
