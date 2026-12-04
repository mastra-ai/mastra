---
'@mastra/client-js': patch
---

`completeProviderOAuth` now resolves to the exported `OAuthCompleteResponse`. When the account was already connected it carries `alreadySignedIn: { label? }`, and each account in `providers()` can carry its `owner`.
