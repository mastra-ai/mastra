---
'@mastra/factory': minor
---

Added support for several subscriptions of one provider per member. A member can connect up to 10 Claude Pro/Max, ChatGPT, GitHub Copilot or SuperGrok accounts per provider, and an organization 10 shared ones. Over the cap, sign-in returns 409 `account_limit_reached`.

Each account is listed on its provider in `GET /web/config/providers` under `accounts`, with its id, its name (the email for Claude, ChatGPT and SuperGrok) and `owner`. Members see `owner` on a shared account only when they are org admins.

New routes act on one account: `PATCH /web/config/providers/:provider/oauth/accounts/:accountId` renames it, `DELETE` on the same path signs it out and keeps the others. Starting a sign-in with `addAccount: true` adds a subscription, and with `accountId` signs in again to one.

Signing in with an account that is already connected updates it instead of adding it twice, keeps a name set with rename, and the completion returns `alreadySignedIn: { label? }`. GitHub Copilot shares no account identity, so the same subscription signed in twice there counts as two accounts.

When one subscription hits its rate limit or quota, the next request moves to the member's next subscription of that provider before falling back to another model, and the transcript records which account it switched to. Members with one subscription see no change.
