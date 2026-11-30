---
'@mastra/evals': patch
---

Fixed the completeness scorer throwing `Cannot read properties of undefined (reading 'some')` when attached to a workflow step. The step's input and output text are now scored and the score is saved, the same way the LLM-judge scorers already handle workflow steps.
