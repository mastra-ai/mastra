---
'@mastra/code-sdk': patch
---

Fixed a Mastra Code run changing its fallback route or thinking level partway through when another server ran one of its steps or resumed it. The host model route (`resolveModelRoute`) and the thinking level are now resolved once when a run starts and reused for the rest of the run. A changed model pack, session thinking level or host default (`resolveDefaultThinkingLevel`) applies from the next run.
