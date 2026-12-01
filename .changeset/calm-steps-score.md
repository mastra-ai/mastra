---
'@mastra/evals': patch
---

Fixed nine built-in code scorers crashing when attached to a workflow step: content similarity, keyword coverage, textual difference, tone, and the `includes`, `excludes`, `equals`, `matches` and `similarity` checks. They now score the text in the step's input and output values, and the score is saved.
