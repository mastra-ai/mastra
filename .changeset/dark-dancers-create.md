---
'@mastra/code-sdk': patch
---

Fixed a Mastra Code run changing its host model route or thinking level partway through when another server ran one of its steps or resumed it. Both are now resolved once when a run starts and reused for the rest of the run.

- The session's thinking level is fixed for every host. A changed session level or host default (`resolveDefaultThinkingLevel`) applies from the next run. A route entry that sets its own `thinkingLevel` still runs at that level.
- The host route is fixed for hosts that set `resolveModelRoute`. The run keeps the route it started with, or keeps none if it started with none. A changed route applies from the next run.

Three cases are not covered. A session's own model pack route, used when the host sets no `resolveModelRoute` or it returned no route, is still read from session state on each resolution. A run started before this version has nothing pinned, so it behaves as before until it ends. A server that has no credential for an entry of the kept route stops the route at that entry, and does not try the entries after it.
