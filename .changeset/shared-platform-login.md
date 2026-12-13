---
'@mastra/platform': minor
'mastra': patch
---

Share browser login, token verification and exchange, and organization listing through `@mastra/platform/auth`. Hosts own credential storage. The CLI continues using `~/.mastra/credentials.json`.

```ts
import { startBrowserLogin, listOrganizations } from '@mastra/platform/auth';

const login = await startBrowserLogin({ openBrowser: false });
console.log('Sign in at', login.url);
const { token } = await login.credentials;
const organizations = await listOrganizations(token);
```
