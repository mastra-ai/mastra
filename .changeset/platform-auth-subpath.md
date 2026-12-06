---
'@mastra/platform': minor
---

Added `@mastra/platform/auth` for signing in to Mastra Platform from terminal apps. It opens browser sign-in, saves and loads `~/.mastra/credentials.json`, verifies and refreshes tokens, and lists your organizations.

```ts
import { startBrowserLogin } from '@mastra/platform/auth';

const login = await startBrowserLogin({ source: 'my-cli' });
console.log(`Sign in at ${login.url}`);
const credentials = await login.credentials;
```

Pass `refreshingFetch(credentials)` as `MastraPlatform`'s `fetch` to stay signed in: when the access token expires, it refreshes and retries the request.
