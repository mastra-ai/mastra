---
'@mastra/code-sdk': patch
---

Preparing tenant model credentials again on the same request context within 15 seconds, for the same user and session, now reuses the resolved credential policy instead of looking it up again. Each model call still checks the policy on its own copy of the context.
