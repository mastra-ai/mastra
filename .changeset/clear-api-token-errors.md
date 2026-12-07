---
'mastra': patch
---

Fixed misleading auth errors when using `MASTRA_API_TOKEN`. A rejected token now reports that the token was rejected instead of "Session expired. Run: mastra auth login", the CLI no longer silently falls back to a saved browser session, and `mastra auth whoami` verifies the token before reporting it as authenticated.
