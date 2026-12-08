---
'@mastra/code-sdk': patch
---

Fixed a Mastra Code run changing its host model route or thinking level partway through when another server ran one of its steps or resumed it. The host route (`resolveModelRoute`) and the thinking level are now resolved once when a run starts and reused for the rest of the run. A changed host route, session thinking level or host default (`resolveDefaultThinkingLevel`) applies from the next run.

This covers hosts that set `resolveModelRoute`. A session's own model pack route, used when the host sets none, is still read from session state on each resolution.
