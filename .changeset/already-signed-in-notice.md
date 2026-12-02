---
'@mastra/factory': patch
'@mastra/client-js': patch
'@mastra/playground-ui': patch
'mastracode': patch
---

Signing in to a subscription you already hold now says so instead of looking like a new account. "Add another account" with the same Claude, ChatGPT or SuperGrok account renews that account's sign-in, adds nothing, and shows "work@example.com is already signed in. Its sign-in was renewed, and no account was added." in Factory and in `/login`.

Factory's sign-in completion (`POST …/oauth/complete` and `…/oauth/poll`) returns `alreadySignedIn: { label? }` in that case, typed as `OAuthCompleteResponse` in `@mastra/client-js`.

A provider with a single subscription now shows its name and email under the provider in Models settings, and offers "Rename account" in its menu. The rename dialog says which account it is: "Signed in as work@example.com."
