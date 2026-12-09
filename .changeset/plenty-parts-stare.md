---
'@mastra/core': patch
---

Fixed `getWebRequest()` and `getRequestHeader()` from `@mastra/core/server` rejecting the `request` passed to `SimpleAuth`'s `authorizeUser` callback under strict TypeScript (TS2345). Both helpers and the `MastraAuthRequest` and `HonoRequestLike` types are now the same ones `@mastra/core/auth` exports, so `getRequestHeader()` also reads plain-object (Express-style) headers. See [#32512](https://github.com/mastra-ai/mastra/issues/32512).

`HonoRequestLike` now matches the request Mastra actually passes to auth callbacks: `header()` is optional and `headers` may be a plain object. If you read headers off this type directly, use `getRequestHeader()` instead:

```ts
// Before
const cookie = request.header('Cookie');

// After
import { getRequestHeader } from '@mastra/core/server';
const cookie = getRequestHeader(request, 'Cookie');
```

`getRequestHeader()` returns `null` (not `undefined`) for a missing header, so update checks like `cookie !== undefined` to `cookie != null`.
