# Factory session view on managed agents: parity matrix

Source: `packages/server/src/server/handlers/agent-controller.ts`, `packages/core/src/agent/agent.ts`, `client-sdks/{client-js,react}`.

Finding: most controller routes are thin wrappers over core `Agent` or memory. The controller adds session identity, per-session state (mode/model/permissions/thinking) and the chunk→event translation (`session-run-engine.ts`).

| View feature                                             | Controller source                                            | Managed-agent path today                                                                                                                 | Gap                                                                |
| -------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Send / stream / abort                                    | session stream, abort                                        | `agent.stream`, `/agents/:id/threads/abort`, `runs/:runId/abort`                                                                         | none                                                               |
| Follow-up / steer                                        | follow-up, steer                                             | `queueMessage`, `sendSignal`                                                                                                             | map semantics                                                      |
| Reconnect / live tail                                    | session stream SSE                                           | `subscribeToThread` (`withInitialHistory`, `withRunStatus`), `observe`                                                                   | none (used by `useChat`)                                           |
| Tool approval / suspension                               | tool-approval, tool-suspension                               | `approveToolCall`/`declineToolCall`/`sendToolApproval`/`resumeStream`                                                                    | none                                                               |
| Thread list/create/rename/delete/clone                   | `session.thread.*`                                           | memory thread routes                                                                                                                     | clone missing                                                      |
| History paging                                           | threads/:id/messages                                         | memory messages route                                                                                                                    | none                                                               |
| Goal panel                                               | `agent.get/set/clear/updateObjective*`                       | core methods exist, **no `/agents/:id` route**                                                                                           | add 4 agent routes                                                 |
| Goal evaluation rows                                     | `goal_evaluation` event                                      | `goal` / `is-task-complete` chunks                                                                                                       | client mapping                                                     |
| Usage / tokens/sec                                       | `usage_update` event                                         | `step-finish`/`finish` usage                                                                                                             | client mapping                                                     |
| OM progress / phases                                     | `om_status` + `om_*` events (computed in session-run-engine) | `data-om-*` parts from memory processor; OM record route                                                                                 | port progress derivation from engine to a shared pure fn           |
| Thinking level                                           | `session.model.switch(id,{thinkingLevel})`                   | per-request `providerOptions`; `@mastra/core/llm/reasoning` maps levels                                                                  | per-thread persistence (thread metadata)                           |
| Model switch per session                                 | session model                                                | per-request model override on managed agent                                                                                              | persistence, same as thinking                                      |
| Mode (plan/build)                                        | session mode                                                 | none                                                                                                                                     | product decision: drop or model as agent variant                   |
| Permissions (per category/tool)                          | `session.permissions.*` (controller-only)                    | `requireToolApproval` per request                                                                                                        | needs a store + route; or hide                                     |
| Notifications / signals                                  | session notifications                                        | `sendSignal`, signal providers                                                                                                           | map events                                                         |
| Tasks / subagents                                        | `task_updated`, `subagent_*`                                 | background-task chunks                                                                                                                   | map; subagent events partial                                       |
| Session state (variables, handoff prompt, display state) | `session.state`                                              | not needed: handoff prompt rides router `location.state` via SessionHost; model/thinking live in thread metadata; goal has its own route | none (no consumer; add a thread-state route only when one appears) |
| Workspace / sandbox status                               | controller workspace                                         | managed-agents sandbox + workspace routes                                                                                                | map                                                                |

## Plan

1. **Core/server (OSS):** add `/agents/:id/threads/:threadId/objective` GET/PUT/PATCH/DELETE over existing Agent methods; thread-state read/write route; thread clone. Extract OM progress + chunk→TranscriptEntry translation into a pure shared module (from `session-run-engine.ts`) both controller and client use.
2. **playground-ui:** `ManagedAgentSessionProvider` on `useChat`/`subscribeToThread`, filling the chat contexts; goal/permissions/mode/thinking optional via capabilities.
3. **Per-thread settings** (model, thinking) persisted in thread metadata.
4. **Decided (Nov 28):** plan/build mode is dropped. Permissions are hidden for now and will be redesigned separately, not ported from the controller.
5. Platform sessions stay under the Factory UI routes (`/:org/:project/factory/...`).
6. Platform s4 renders the view against this provider with MSW; Factory keeps the controller provider until parity is proven, then switches.

## s4 — Platform mount on managed agents

MSW = `VITE_MOCK_FACTORY=true`. Live = local managed-agents runtime (port 3080) via the Platform bridge (port 3010), agent "Mono Smoke".

The first MSW pass matched broken paths (`/agents/agents/:id`, slug project id), so it hid two bugs that made every live call 404. Both are fixed (fe6c1fd06f, 203c363079), the mocks now match the real routes, and the MSW rows below were re-confirmed afterwards by the route tests (30/30).

| Flow                                  | MSW                                                                              | Live                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Open thread with history              | works                                                                            | works                                                                         |
| Send + stream reply                   | works                                                                            | works                                                                         |
| Approve tool (send-tool-approval)     | works                                                                            | not tested: agent has no approval-gated tool                                  |
| Switch thread (sidebar Sessions list) | works                                                                            | works                                                                         |
| New session draft (`/new` → uuid)     | works                                                                            | works                                                                         |
| Global session search (⌘K)            | gap: Platform ⌘K palette shadows Factory search                                  | same                                                                          |
| Workspace viewer                      | absent: `WorkspaceViewerPanel` stayed in factory-ui; the view renders no trigger | same; agent has no workspace                                                  |
| Model picker                          | read-only, "No model"                                                            | same: `/web/config/models` 404 on bridge                                      |
| Factory board                         | works                                                                            | gap: no Platform route serves `/web/factory/...`; stays mock-only by decision |
| Sessions reachable from board         | works: sidebar falls back to the project's first managed agent                   | works, even while the board shows its load error                              |
| Fonts                                 | blocked by Vite `server.fs.allow` under link overrides (local-only)              | same                                                                          |
| Absent by design                      | goal, clone, per-thread model/thinking, OM progress, permissions, mode           | same                                                                          |

Findings:

- Project id: Factory routes and the sidebar read the raw URL slug; the bridge only accepts the UUID. Use `useParams` from `shared/lib/platform-route-params` and the resolved `projectId`.
- Base URL: the bridge mounts agents and memory under the project root; the client base must be `projectServerApiBase(projectId)` with `apiPrefix: ''`, not `.../agents`.
- Test env: with the local React 19.3 overrides, 10 frontend files fail in `/tmp/fbui`. On a clean worktree they fail the same way at the baseline, except KnowledgePage, which passes on a clean worktree at every one of the four commits. Environment issue, not these commits.
