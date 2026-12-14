---
'@mastra/auth-workos': minor
---

Added `WorkOSAgentIdentity`, an agent identity provider backed by WorkOS Agent Auth. Each Mastra agent maps to a WorkOS agent blueprint, created on first use. Agents can mint short-lived autonomous or user-delegated tokens, and inbound agent tokens are verified against the WorkOS JWKS.

```typescript
import { Mastra } from '@mastra/core';
import { WorkOSAgentIdentity } from '@mastra/auth-workos';

const mastra = new Mastra({
  agents: { support },
  identity: new WorkOSAgentIdentity({ organizationId: 'org_123' }),
});

const { token } = await mastra.getIdentity()!.getToken({ agentId: 'support' });
```

Autonomous tokens are cached and replaced shortly before they expire, and `revoke()` clears the cache for that agent. `getToken` rejects `audience`, `scopes`, and `onBehalfOf` instead of ignoring them or falling back to an autonomous token. `subjectToken` is a user access token only.
