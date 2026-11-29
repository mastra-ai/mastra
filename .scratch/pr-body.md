## Summary

Factory's session thread view (transcript, composer, status line, goal panel, global search, and parts of the workspace viewer) moves from `factory-ui` to `@mastra/playground-ui/domains/factory/session/thread`. Other hosts, starting with Platform on managed agents, can then render the same view without Agent Controller code.

- The view reads routing and Factory data only through `SessionHostContext`. It gets run, goal, thread and model actions through `ChatSessionActionsContext` and the chat contexts.
- Goal, thread list, follow-up, thinking, model switching and permissions are optional. When one is missing, its UI is hidden.
- `factory-ui` keeps `RouterSessionHost`, its Agent Controller-backed providers and route/thread sync, and mounts the shared view. Routes, cache keys and invalidations are unchanged.
- Thinking helpers come from `@mastra/core/llm/reasoning`. The view no longer imports `@mastra/code-sdk`, `@mastra/factory`, `react-router` or `factory-ui`.

Stacked on #31837.

## Test plan

- [x] playground-ui: typecheck, build, oxlint (`--deny-warnings` on the moved files), 302 factory domain tests
- [x] factory-ui: typecheck 0, oxlint clean, vitest 2705 passed / 3 known failures (AppStartup, ComposerThinkCommand `/think`, WorkspaceViewerPanel large file)
- [x] New `SessionOptionalCapabilities` test: each missing capability hides its commands and UI; a positive control shows all of them
- [x] grep: no moved file imports factory-ui, react-router, `useAgentController*`, `api/*` or `@mastra/code-sdk`
- [x] Web scenario suite (tool approval, thread create/switch, goal loop, model switch, streaming, workspace status) matches the commit before this stack
- [ ] Live click-through: deferred to the Platform mount (s4), which renders this same view
