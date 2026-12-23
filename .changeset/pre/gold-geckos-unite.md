---
"@mastra/temporal": patch
---

Fixed the trace of a nested workflow on Temporal. A nested workflow now uses its own `tracingPolicy`, as the default workflow engine does. Before, it used the policy of the workflow that started the run.
