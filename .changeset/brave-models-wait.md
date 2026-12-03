---
'@mastra/core': patch
---

Fixed a resumed run that fails on its restored model without trying the healthy models ahead of it. When a suspended run resumes and finds its model at another position in the model list, the models now ahead of it were not tried in this run. If the restored model fails, even after a processor retry, the run now tries them too.
