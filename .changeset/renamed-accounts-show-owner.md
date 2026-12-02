---
'@mastra/code-sdk': minor
'mastracode': patch
'@mastra/factory': patch
'@mastra/playground-ui': patch
---

A renamed subscription still shows whose it is. Rename a Claude account to "Work" and the account list shows "Work" with its email beside it, in `/login` and in Factory's Models settings. An account that kept its email as its name shows it once.

OAuth providers gain an optional `getAccountOwner(credentials)` that reads the owner from the stored credentials: the email for Claude, ChatGPT and SuperGrok, the GitHub login for GitHub Copilot. Copilot now keeps that login in its credentials at sign-in and across refreshes. Factory's provider list returns it on each account as `owner`.
