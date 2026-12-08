---
'@mastra/code-sdk': patch
---

Fixed intermittent "No usable credential" failures when Observational Memory and the main agent used the same model at once. Calls such as the provider lookup no longer reuse the request copy of another model call that is still running; each call now prepares credentials on its own copy.
