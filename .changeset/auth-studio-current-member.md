---
'@mastra/auth-studio': minor
---

Added `getCurrentMember(userId, { maxAgeMs })` to `MastraAuthStudio` for access decisions. It answers from a member list at most `maxAgeMs` old (one minute by default), so a role change or removal is noticed within that time. It returns `null` only when the fresh list doesn't include the user, and throws when the list can't be fetched, so an outage isn't treated as "not a member".

```ts
const member = await auth.getCurrentMember(userId);
if (!member) return deny();
const role = member.role; // e.g. 'viewer', 'member', 'admin'
```
