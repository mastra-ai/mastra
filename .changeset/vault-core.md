---
'@mastra/core': minor
---

Added `Vault` (Enterprise) at `@mastra/core/vault/ee`: a credential broker that lets agents, tools and sandboxes call third-party APIs without ever seeing the secret. Grants bind a credential to hosts for an agent, user or org; sessions get a signed token; `vault.fetch(token, request)` attaches the credential upstream. Pluggable `VaultStore`, `GrantSigner` and `CredentialSource`, plus `agentIdentitySource` for agent identity tokens.
