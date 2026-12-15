---
'@mastra/core': patch
---

Fixed canceled workflow runs retrying failed steps. Once a run is canceled, a failed step is no longer retried and a pending retry delay ends early, so the step's side effects don't run again after cancel ([#33180](https://github.com/mastra-ai/mastra/issues/33180)).
