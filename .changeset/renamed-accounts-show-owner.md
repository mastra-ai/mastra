---
'@mastra/code-sdk': minor
'mastracode': patch
---

A renamed subscription still shows whose it is. Rename a Claude account to "Work" and `/login` shows "Work" with its email beside it. An account that kept its email as its name shows it once.

OAuth providers gain an optional `getAccountOwner(credentials)` that reads the owner from the stored credentials: the email for Claude, ChatGPT and SuperGrok, the GitHub login for GitHub Copilot. Copilot now keeps that login in its credentials at sign-in and across refreshes.

`AuthStorage.heldAccountId(providerId, credentials, exceptId?)` names the stored account that already holds a subscription, matched the way `addAccount` matches it: same account identity, same refresh token, or an id from before account ids were minted.
