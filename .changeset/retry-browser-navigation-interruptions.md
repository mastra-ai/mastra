---
'@mastra/core': patch
---

Browser tools now report "Execution context was destroyed" as a retryable `navigation_interrupted` error when the page navigates mid-operation, so agents know they can retry once the page settles.
