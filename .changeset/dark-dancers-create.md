---
'@mastra/code-sdk': patch
---

Fixed a Mastra Code run changing its host model route or thinking level partway through when another server ran one of its steps or resumed it. Both are now resolved once when a run starts and reused for the rest of the run.

- The thinking level is fixed for every host. A changed session level or host default (`resolveDefaultThinkingLevel`) applies from the next run.
- The host route is fixed for hosts that set `resolveModelRoute`, including a run that started with no route. A changed route applies from the next run.

A session's own model pack route, used when the host sets no `resolveModelRoute`, is still read from session state on each resolution.
