---
'@mastra/auth-studio': minor
---

`MastraAuthStudio` now resolves user IDs to organization members, so Studio shows names, emails and avatars instead of raw IDs (for example `user_01K…`) where it displays who created a resource, such as stored agent authors.

It caches the organization's member list, fetches it again once a day, and refreshes it sooner when it sees a user ID it doesn't know yet (at most once a minute).

The lookup needs an organization API key: set `MASTRA_PLATFORM_SECRET_KEY`, or pass the key directly as shown below. Deployed Studios can't use their automatically provided `MASTRA_PLATFORM_ACCESS_TOKEN` for this lookup yet. Until you add an organization API key, they keep showing user IDs. When several credentials are available, any that are refused are skipped.

```ts
new MastraAuthStudio({ platformAccessToken: process.env.MY_PLATFORM_KEY });
```
