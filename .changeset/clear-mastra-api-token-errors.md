---
'mastra': patch
---

Fixed misleading sign-in errors when using `MASTRA_API_TOKEN` ([#32507](https://github.com/mastra-ai/mastra/issues/32507)).

**Rejected tokens:** previously, when the platform rejected the token in `MASTRA_API_TOKEN`, commands such as `mastra deploy` and `mastra env list` said "Session expired. Run: mastra auth login". That advice doesn't apply to headless runs. They now report `MASTRA_API_TOKEN was rejected (401). Check that the token is valid and not revoked.` and stop instead of retrying the same token. Browser login sessions still get the existing message and are still refreshed automatically.

**`mastra auth whoami`:** it now checks `MASTRA_API_TOKEN` with the platform before reporting "Authenticated via MASTRA_API_TOKEN". If the token can't be verified, it prints an error and exits with code 1.
