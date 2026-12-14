---
'@mastra/platform': minor
---

Pass `sessionToken: async () => getCurrentSessionToken()` to `MastraPlatform` to resolve host-managed user credentials per request. Projects inherit the provider, including for delegated Memory search and processors, read-only Knowledge, and sandbox requests. These operations require a server supporting user sessions.

```ts
import { MastraPlatform } from '@mastra/platform';

const platform = new MastraPlatform({ sessionToken: () => host.getCurrentSessionToken() });
const projects = await platform.projects.list();
```

The host owns sign-in, storage, and refresh. Return the current bearer token without the `Bearer` prefix, or throw on logout. The SDK does not fall back to a project key when the callback fails.
