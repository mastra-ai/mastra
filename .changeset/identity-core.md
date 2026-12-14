---
'@mastra/core': minor
---

Added `AgentIdentity` for issuing and verifying short-lived agent tokens. Configure a provider with `new Mastra({ identity })` and access it through `mastra.getIdentity()`. Use `AgentIdentityAuth` to authenticate inbound agent requests. Discovery helpers publish OAuth metadata and `auth.md`. This feature requires an Enterprise license in production.
