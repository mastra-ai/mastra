---
'@mastra/auth-workos': minor
---

Added `WorkOSAgentIdentity` for autonomous and user-delegated tokens, token verification, and session revocation. The provider creates WorkOS blueprints or uses IDs you supply, caches autonomous tokens until shortly before expiration, and exposes the verified organization as `organizationId`. This feature requires an Enterprise license in production.
