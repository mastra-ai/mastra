---
'@mastra/auth-studio': minor
---

Added `getCurrentMember(userId, { maxAgeMs })` and `canListMembers` to `MastraAuthStudio` for access decisions.

- `getCurrentMember` answers from a member list at most `maxAgeMs` old (one minute by default), so a role change or removal is noticed within that time.
- It returns `null` only when the fresh list doesn't include the user. It throws when the list can't be fetched, so an outage isn't treated as "not a member".
- After a failed fetch, it throws for ten seconds without asking the shared API again.
- `canListMembers` is `false` when the deployment has no `MASTRA_PLATFORM_ACCESS_TOKEN` or `MASTRA_PLATFORM_SECRET_KEY` to list members with.

```ts
if (!auth.canListMembers) return deny();
const member = await auth.getCurrentMember(userId);
if (!member) return deny();
const role = member.role; // e.g. 'viewer', 'member', 'admin'
```
