---
'@mastra/core': patch
---

Fixed LLM judge calls in experiments not counting toward the experiment. A scorer's judge model calls now carry the experiment id, so metrics filtered by an experiment include what its judges cost.
