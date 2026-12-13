---
'@mastra/platform': minor
'mastra': patch
---

Expose browser login, refresh, resource discovery and service credential management through `@mastra/platform/auth`. The Mastra CLI now uses the shared login and credential helpers while keeping its terminal prompts.

```ts
import { startBrowserLogin, listOrganizations } from '@mastra/platform/auth';

const login = await startBrowserLogin({ openBrowser: false });
console.log('Sign in at', login.url);
const { token } = await login.credentials;
const organizations = await listOrganizations(token);
```
