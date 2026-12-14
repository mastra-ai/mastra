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

Autonomous tokens are cached and replaced shortly before they expire. Cache and in-flight coordination stay in this process. `revoke()` lists sessions by blueprint id, so that scan can end another replica's active sessions. The scan misses sessions created after it. It also ends a session created by a request already in flight in this process. A later revoke that starts while an earlier one is still running is waited out before a new token is issued. `getToken` rejects `audience`, `scopes`, `onBehalfOf`, an empty `subjectToken`, and `organizationId` on a user-delegated request, instead of ignoring them or falling back to an autonomous token. `subjectToken` is a user access token only. Registration `subject` and `blueprintId` are the blueprint id. A verified token's `subject` is the registration id, and its `blueprintId` is what you compare with the registration. Verification accepts the token only when `sub_profile` is `ai_agent`. `agent_blueprint_id` maps that token to a blueprint and doesn't authenticate a user token, even when the user token carries a blueprint id. A deployment with more than one process must pass `blueprints` created ahead of time. If that map already names the agent, the first request uses it. Otherwise this process looks up `mastra:<agentId>` by name and creates a blueprint only when that lookup finds nothing. WorkOS returns 409 when the name is already in use, and this process then looks up that blueprint. It uses the blueprint when the lookup finds it, and throws the 409 error when the lookup doesn't. A successful create in one process isn't merged with a successful create in another. A license rejected after startup denies issuance, including a cache hit and a call already in flight, and denies verification. The in-flight WorkOS call isn't cancelled. A pending validation still allows both.
