---
'@mastra/evals': patch
---

Fixed the completeness scorer throwing `Cannot read properties of undefined (reading 'some')` when attached to a workflow step. It now scores the text in the step's input and output values, whatever their field names, and the score is saved.
