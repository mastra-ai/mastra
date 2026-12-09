---
'@mastra/core': patch
---

Fixed `getWebRequest()` and `getRequestHeader()` from `@mastra/core/server` rejecting the `request` passed to `SimpleAuth`'s `authorizeUser` callback under strict TypeScript (TS2345). Both helpers and the `MastraAuthRequest` and `HonoRequestLike` types are now the same ones `@mastra/core/auth` exports, so `getRequestHeader()` also reads plain-object (Express-style) headers. See [#32512](https://github.com/mastra-ai/mastra/issues/32512).
