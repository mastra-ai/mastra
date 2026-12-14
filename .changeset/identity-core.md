---
'@mastra/core': minor
---

Added `AgentIdentity`, an Enterprise primitive that gives agents verifiable identities. Providers extend it to register agents, issue short-lived (optionally delegated) tokens, and verify inbound agent tokens. `register()` is idempotent in one process. Across processes it is idempotent only when the provider rejects a duplicate or the caller passes an id created ahead of time. `revoke()` is optional and provider-specific: it doesn't have to delete the identity or reject every already issued token. Cache and in-flight coordination are process-local. A provider may also scan shared sessions and end another process's active sessions returned by that scan, which still misses sessions created after it. In production, constructing a provider, `AgentIdentityAuth`, agent auth discovery routes, or `Mastra({ identity })` requires a valid EE license. A license rejected after startup also denies inbound agent auth, including a verification already in flight. `AgentIdentityAuth` only authorizes callers it authenticated, so a denying user provider in `CompositeAuth` is not overridden.

```ts
import { Mastra } from '@mastra/core';

const mastra = new Mastra({ identity: myProvider });
const { token } = await mastra.getIdentity()!.getToken({ agentId: 'support', scopes: ['tickets:read'] });
```

Added `AgentIdentityAuth`, a server auth provider that accepts agent tokens verified by the configured `AgentIdentity`. The calling agent is available as the request user with `kind: 'agent'`. Combine it with a user auth provider through `CompositeAuth` to accept both users and agents.

Added `agentAuthDiscoveryRoutes()` to publish agent auth discovery from a Mastra server: `/.well-known/oauth-protected-resource` with an `agent_auth` block, authorization-server metadata at the RFC 8414 path for the configured issuer (including `response_types_supported`), an agent-readable `/auth.md`, and an OAuth Client ID Metadata Document per agent at `/agents/:agentId/client-metadata.json`. Client metadata advertises `client_credentials` only when the client authenticates with `agentJwksUri`.

```ts
new Mastra({
  server: {
    apiRoutes: [
      ...agentAuthDiscoveryRoutes({
        baseUrl: 'https://api.example.com',
        serviceName: 'Acme',
        authorizationServers: ['https://acme.authkit.app'],
        agents: [{ id: 'support' }],
      }),
    ],
  },
});
```
