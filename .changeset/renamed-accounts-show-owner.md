---
'@mastra/code-sdk': minor
'mastracode': patch
---

A renamed subscription still shows whose it is. Rename a Claude account to "Work" and `/login` shows "Work" with its email beside it. An account that kept its email as its name shows it once.

OAuth providers gain an optional `getAccountOwner(credentials)` that reads the owner from the stored credentials: the email for Claude, ChatGPT and SuperGrok, the GitHub login for GitHub Copilot. Copilot now keeps that login in its credentials at sign-in and across refreshes.

`AuthStorage.addAccount` takes `renewHeld` alongside `replaceAccountId`: when another account already holds the subscription, or the aimed account is gone, it renews that account or adds a new one instead of overwriting the aimed one.
