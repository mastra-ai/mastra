---
'@mastra/auth-studio': minor
---

`MastraAuthStudio` now resolves user IDs to organization members, so Studio shows names, emails and avatars instead of raw IDs (for example `user_01K…`) where it displays who created a resource, such as stored agent authors.

It caches the organization's member list and keeps using it. Once a day it checks for updates in the background, and when it sees a user ID it doesn't know yet it fetches the list right away (at most once a minute).

```ts
// Set MASTRA_PLATFORM_SECRET_KEY to an organization API key
const auth = new MastraAuthStudio();

const user = await auth.getUser('user_01K...');
// { id: 'user_01K...', name: 'Ada Lovelace', email: 'ada@example.com', avatarUrl: '...' }
// or null for IDs that aren't organization members
```

The lookup uses the deployment's platform credentials. Today it needs an organization API key in `MASTRA_PLATFORM_SECRET_KEY`. Deployed Studios can't use their automatically provided `MASTRA_PLATFORM_ACCESS_TOKEN` for this lookup yet, so until a `MASTRA_PLATFORM_SECRET_KEY` is set they keep showing user IDs.
