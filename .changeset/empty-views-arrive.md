---
'@mastra/code-sdk': patch
---

Preparing tenant model credentials again on the same request context within 15 seconds, for the same signed-in user, organization and session, now reuses the resolved credential policy instead of looking it up again. Each model call still checks the policy on its own copy of the context.

If you register your own tenant resolver with `setCredentialStoreProvider`, it is now called less often: not again for the same request context within 15 seconds unless the signed-in user, organization, session, resource or thread changes. A resolver that reads other request context values is not asked again when those change. A credential store can implement the new optional `ensureFresh()` to keep its cached credentials current when a policy is reused.
