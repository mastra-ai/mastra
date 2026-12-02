---
'@mastra/factory': minor
---

Added support for several subscriptions of one provider per member. In Settings, a connected Claude Pro/Max, ChatGPT, GitHub Copilot or SuperGrok row now offers **Add another account**. Each account gets its own row, labelled with the account name the provider shares (an email for Claude, ChatGPT and SuperGrok), with its own **Rename**, **Sign in again** and **Remove account**. **Rename** names an account the provider shares no name for, which otherwise shows as Account 1, Account 2.

A member can connect up to 10 accounts per provider, and an organization 10 shared ones. Signing in with an account that is already connected updates it instead of adding it a second time. GitHub Copilot shares no account identity, so the same subscription signed in twice there counts as two accounts. Signing in again keeps a name set with **Rename**.

When one subscription hits its rate limit or quota, the next request moves to the member's next subscription of that provider before falling back to another model, and the transcript says which account it switched to. Members with one subscription see no change.
