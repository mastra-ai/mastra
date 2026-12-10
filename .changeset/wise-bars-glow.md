---
'@mastra/factory': patch
---

Factory sessions with a GitHub repository no longer rewrite unchanged GitHub token refresh details, or an unchanged memory settings row, into the request context on every lookup, so agents can reuse their workspace and memory lookups within a run instead of repeating them.

Factory declares the request context values its model credential policy depends on (the signed-in user and organization, and the session, resource and thread), so preparing the same request context again within 15 seconds of its last policy lookup reuses that policy instead of looking it up again, as long as those values are unchanged. A change to a session, its project or its run binding is not seen by a reuse: it is seen by the next preparation of that request context that starts 15 seconds or more after its last lookup. Each model call still looks the policy up on its own copy of the context.
