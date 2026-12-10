---
'@mastra/factory': patch
---

Factory sessions with a GitHub repository no longer rewrite unchanged GitHub token refresh details, or an unchanged memory settings row, into the request context on every lookup, so agents can reuse their workspace and memory lookups within a run instead of repeating them.

Factory declares the request context values its model credential policy depends on (the signed-in user and organization, and the session, resource and thread), so preparing a run reuses the policy for up to 15 seconds instead of looking it up several times. A change to a session, its project or its run binding reaches an already prepared request context within those 15 seconds; each model call still looks the policy up.
