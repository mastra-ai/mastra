---
'@mastra/factory': patch
---

A new sandbox starts faster when the environment has more than one repository: the other repositories now sync while the session's own repository checks out, instead of after it. Setup commands still run one at a time.
