---
'@mastra/code-sdk': patch
---

Claude Pro/Max sign-ins now keep the account's id and email from Anthropic's token response. The account manager names each Claude account by its email, and signing in again to an account already connected updates it instead of adding it a second time.
