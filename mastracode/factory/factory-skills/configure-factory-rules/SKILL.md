---
name: configure-factory-rules
description: Configure board-owned lifecycle, policy, phase-semantics, tool-result and integration event rules, plus intake routing
---

# Configure Factory Rules

Help the user change Factory policy in the typed deployment configuration. Factory rules are trusted server code. Never place deployment policy in this skill, repository instructions, browser code, or a parallel actions system.

## Find the configuration

1. Search for `new MastraFactory`, its `boards` option, `factory.upsertBoard` calls, `defineBoard` (and its `events` handlers), `configVersion`, and the project's intake routes.
2. Read the existing rule configuration and its tests before editing.
3. Import rule helpers and types from the same local Factory module used by the deployment.
4. For custom-board handlers, integration event handlers or phase semantics (`kind`, `role`), edit the installed `defineBoard()` definition. For tool-result rules, add `tools: { <toolName>: { onResult } }` to the installed `defineBoard()` definition of the board whose seat produces the result. For which items become cards and where they land, edit the project's intake routes. Integration constructors take no `rules` option.

Do not guess a file path. Factory deployments can assemble `MastraFactory` from different entry points.

## Preserve the public shape

A phase starts its work only through its stored `runner` (`skill`, `context`, `instructions`, `goal`); `onEnter`, `onExit` and an `outcomes` map in `defineBoard()` are ignored with a warning (a list of outcomes, `[{ key, label, to }]`, is what a working phase's session reports). Work installs automatically with preferred defaults. Custom boards are installed through `boards` or written into projects with `factory.upsertBoard()`. `includeDefaultBoards` is deprecated and ignored: Factory adds Work only to a project with no boards.

Remove former global `rules.work` and `rules.review` configuration. There is no board override API. To customize Work, write a board under the `work` key with `factory.upsertBoard(board, { projects: 'all' })` at every startup, preferably starting from the exported `workBoard` phases; projects created later get it instead of Factory's Work. The Review board is retired: its pull requests live in Work's Review phase (`pr-review`), and `review` can't be used as a board ID. Keep the built-in phase names and roles unless the changed runtime and UI behavior is intentional. There is no global rules tree; `new MastraFactory({ rules })` throws. Set `configVersion` on `MastraFactory` for the audit label. Tool-result rules resolve only from the item's installed board: Work declares none, and custom boards inherit nothing.

By default, every integration arrival stays in its routed board's initial phase (Intake for Work) without starting or suggesting a run. This applies to GitHub, GitLab, Linear, Jira, and incident.io; explicit trusted GitHub review requests without an existing card go directly to Review (`pr-review`). Do not restore default arrival automation on the built-in boards.

The project's intake routes alone decide where provider events place and move cards. Integration handlers and the dispatcher do not add trust checks of their own: who may move a card on a pull request event is a route condition (`actor.trusted`, `pullRequest.trusted`, `pullRequest.working`, `card.phase`). To keep outside authors' pull requests from moving cards or starting runs, put the condition on the route. Do not add a guard to a handler. Merges and closes are no exception: a pull request event, merge or close that no route takes leaves the card where it is. One gate comes before the routes: when a GitHub or GitLab pull request merges or closes while the card still works on another open one, no route sees the event. A merge tells the session that the other pull request is still open; a close sends nothing.

`item.trusted` is available to every route and to `autoStartWhen`. It is the author's trust (always true for items Factory itself authored), except on a GitHub pull request that arrives through a review request with no card: there it is the trust of whoever requested the review, who vouches for the pull request, so a trusted maintainer's request makes an outside author's pull request `item.trusted` when it is filed. That only holds at arrival: the pull request sweep restamps the card with its author's trust (a failed permission lookup keeps the last stamp until a later sweep succeeds), so later `item.trusted` checks (card-move routes, `autoStartWhen` on a later phase) can turn that card away. It is not an author-only filter, and not a lasting vouch. To triage arrivals automatically, file them into a working triage phase with an intake route and let that phase's `runner` start on its own through `autoStart: true`, optionally narrowed with `autoStartWhen` (for example `item.trusted equals true` to limit it to items a trusted person opened or asked Factory to review, and Factory's own pull requests). Do not use a phase `onEnter` handler; it is ignored.

Integrations take no `rules` option: passing one to an integration constructor throws, and there is no integration-wide way to replace or disable a built-in handler. Decide which items become cards and where they go with intake routes. The default `Everything else goes to Work › Intake` route also takes every item the routes above it don't, so narrow or disable it too. Change how cards react to an event on the board that holds them, with `events` in its `defineBoard()` definition:

```typescript
defineBoard({
  id: 'delivery',
  // ...
  events: {
    github: { issueCommentCreated: null },
    linear: {
      issueClosed: context =>
        context.issue.stateType === 'canceled' && context.phase?.nextPhases.includes('canceled')
          ? {
              type: 'transition',
              idempotencyKey: `${context.ingress.id}:canceled`,
              board: 'delivery',
              stage: 'canceled',
            }
          : undefined,
    },
  },
});
```

A board handler runs only for events bound to a card on that board. A handler that returns a decision decides the event for that card, `null` switches the built-in handler off for cards on that board only, and a handler that returns `undefined` (or no handler) leaves the built-in handler as the fallback, if the event has one; events with none, such as GitHub `issueEdited`, get no decision. Events without a card yet, such as issue intake and filing a pull request's own card, always use the built-in handlers. Disabling a handler on a board does not disable authentication, ingestion, or reconciliation bookkeeping.

Do not create an `actions` config or execute authoritative policy in React. Each handler returns one typed `FactoryRuleDecision` or `undefined`.

A pull request's own card and the Work card that authored it move independently, whether the pull request card sits on Work or on the legacy Review board. Never mirror their stages or mark Work Done only because a pull request merged.

## Restrict where cards move

Topology (`nextPhases`) declares the moves that exist, for everyone: people dragging cards, agents and board rules (lifecycle, tool-result and integration handlers). To keep a move from happening, leave it out of the source phase's `nextPhases`. Do not add restrictions to the generic transition service or global rules.

```typescript
backlog: {
  name: 'Backlog',
  kind: 'resting',
  // Cards are built before they ship; nobody closes a card straight from the backlog.
  nextPhases: ['build', 'canceled'],
},
```

Read `src/boards/work.ts` for Work's topology (no skipping Planning, Building only through an approved plan, Building opens the change request and moves the card to Review, keyed `pr-review`). Work has no self-review phase: a board that wants one adds a working phase in the `review` context whose outcomes return the card to its build phase, send it on to pull request review or park it in its first phase. That phase grants `tools: ['source_control_create_change_request']` and ends with `factory_self_review` (`exitTool: { id: 'factory_self_review', autoApprove: true }`), which reports the outcome it names and opens the change request first when that outcome comes with one; the build phase no longer grants the tool, so only self-review opens it; a project stored before this change keeps the `review` self-review phase its Work row holds only if the project had self-review on, cards sit in that phase, or its build phase can't move straight to `pr-review`. Read the project's stored Work board before treating self-review as available. Whether work is finished is the agent's instructions, not the board's: say when to move a card to Done in the phase's skill or `runner.instructions`.

A phase's `tools` can grant any session tool by id, not only `source_control_create_change_request` (**Opens change requests** in the phase editor): built-in source control and Factory tools, custom tools from the Factory `tools` option, and the Mastra Connect tools of the project's active connections (`GET /web/factory/tools` lists them; **Settings → Tools → Session tools** shows them with the phases granting each). The phase editor's **Tools** section shows each tool by its label, grouped as **Source control**, **Factory**, one group per Factory integration, **Custom tools** and one group per Mastra Connect connection, switched on when the phase may call it; turning one off there grants it to every other working phase, and a tool every working phase may call again is granted nowhere, apart from `source_control_create_change_request`, which every working phase then grants, since Factory finds the board's self-review by that grant. The editor locks a switch for `source_control_create_change_request` when changing it would move the board's self-review or pull request review to another phase; to make a review phase the self-review, end it with `factory_self_review` or with that tool. The phase's exit tool and a tool only that phase may call stay switched on. Work's Review (`pr-review`) grants `source_control_review_change_request` (**Reviews change requests**) and `source_control_request_reviewers` (**Requests reviewers**), so the builder can't approve its own change request; a project's stored Work board gets that grant once (`work-review-tools-v1`) unless its Review already grants tools, so a Review whose tools an admin cleared before then gets them back and needs clearing again. Once any phase of a board grants a tool, Factory refuses it to sessions working every other phase, so grant a tool only where you mean to take it from the rest: granting `source_control_resolve_diff_thread` (**Resolves diff threads**) to a self-review phase alone stops the build phase resolving review threads. A tool no phase grants stays open to every phase. Grants only govern the tools Factory adds to sessions: the session's own file, shell, plan, task and MCP tools aren't checked, so granting one of their names scopes nothing. A tool id is at most 64 characters. A phase's exit tool is never restricted by grants, and `factory_transition_work_item`, `factory_report_outcome` and `factory_self_review` can't be granted: they move cards, so every phase keeps them.

A working phase with an `exitTool` ends through that tool, called in the session working the card there. A call that names one of the phase's outcomes (`exitOutcome`, as `factory_self_review` returns) reports it. Otherwise each call is approved (the tool succeeded; for `submit_plan`, the plan was approved), refused (a person declined it, or the tool returned `exitRefused`, such as a rejected plan) or failed (it threw, which reports nothing). `exitTool.approved` names the outcome an approved call reports and `exitTool.refused` the one a refused call reports; with no `refused`, a refused call keeps the card in the phase and the agent tries again, and with no `approved` the session reports the outcome with `factory_report_outcome` once the call was approved. Factory records the result like a reported outcome and moves the card when the run ends; until then an agent's move on to another working phase, and a board rule's move to the phase `approved` names, is rejected with `approval_required`. `factory_report_outcome` refuses the outcomes the exit tool maps; the phase's other outcomes are still reported with it. A run that ends before the exit tool ended the phase gets one more run naming it, then the card needs attention. Board sessions never move cards: they report an outcome with `factory_report_outcome`, from the phase's `outcomes` (`[{ key, label, to }]`, each `to` one of `nextPhases`; one per next phase when unset). A phase's `tools` grants session tools: once any phase of a board grants one, sessions may call it only on cards in a granting phase; a board that grants it nowhere leaves it to every phase. `autoApprove`/`autoApproveWhen` only decide whether the tool approves itself or waits for a person. Work's Planning uses `submit_plan` with `autoApprove: false`, so every plan waits for a person. To approve plans without a person on your own board, set `exitTool.autoApprove` (optionally with `autoApproveWhen`); there is no project setting.

`transitionPolicy` is deprecated: it still runs for boards that set it and logs one warning per board. Do not add new policies; express the flow with `nextPhases` and `exitTool`. Factory no longer records triage classification or acceptance: Work's triage agent sends open non-bugs back to Intake, and a person moving the card on is the approval. Custom boards inherit none of Work's rules through phase or role names.

## Configure board phase semantics

Every phase in `defineBoard()` requires `kind: 'resting' | 'working' | 'terminal'`; working phases also require `role`. Read `src/boards/define-board.ts` for validation and the derived helpers (`phaseKind`, `isWorking`, `isTerminal`, `contextForPhase`, `phaseForContext`) and `src/boards/semantics.ts` for how runtime resolves an item's board and phase. Work's declaration, including its Review phase (`pr-review`), lives in `src/boards/work.ts`.

Runtime reads the installed board's declarations for consent arming, the external-author guard, kickoff seating, run-start lanes, terminal cleanup, and sweeps; nothing name-matches phases, and custom boards inherit nothing from Work. `initialPhase` must be resting. Unknown board or phase fails closed: consent is requested, nothing is cleaned up, no seat is started or revoked.

To make a custom phase terminal or seat an agent in it, change its `kind`/`role` in the definition. Do not add phase-name checks to the transition service, dispatcher, or sweeps. Bound transition tools accept custom phase identifiers and validate live membership and topology on the item's installed board.

## Execute a custom board

Use the custom-board execution example in the Factory README as the configuration pattern. Board and phase identifiers are case-sensitive, 1–128 letters, digits, underscores, or hyphens, beginning with a letter or digit, without surrounding whitespace. Lifecycle, tool-result, and integration decisions may target installed custom phases. Validate membership on the target board, never against a union of installed phase names.

A `transition` decision stays on the item's assigned board. An `upsertLinkedWorkItem` decision may target another installed board; materialization enters that board's declared initial phase before the requested destination. Neither decision can reassign an existing card. Targets are checked before acceptance and before uncommitted deferred effects execute. Committed replay returns its recorded result even if the installed configuration changes.

Working roles identify bindings on the shared Code Agent, not separately configured agents. There is no per-role agent registration option. Declare `invokeSkill` decisions with the working role and a board-owned prompt (or an available skill); do not invent an `agents` configuration. For automatic session preparation, verify the deployment's GitHub integration, project connection and linked repository, sandbox, organization model credentials, and that the phase starts on its own (`autoStart`, optionally `autoStartWhen`); there is no project setting. Enter a working phase through the public transition route as an authorized human when approval is required.

Verify the actual journey: initial entry, lifecycle kickoff, the declared role's phase signal and binding, a bound transition tool, role handoff, completed tool-result ingestion, deferred transition, and terminal cleanup. Polling and persisted-message ingestion resolve the single current phase through the installed board. Live binding, reassignment, revision, topology, approval, and external-author checks still apply. Custom roles named `triage` inherit nothing from Work. A tool-result handler receives normalized `result.status` and `result.value`; it does not receive raw tool arguments. Check the result payload the board's rules need rather than treating every completed tool call as business success.

Any board runs the pull request loop by what its phases declare, never by their keys: a working phase in the `review` context that grants `source_control_create_change_request` (the one ending with `factory_self_review` when several do) self-reviews the builder's branch and opens the change request; another working phase in the `review` context with an outcome that keeps the card in it reviews pull requests (outcomes, attach, re-review on push or review request); the last other working phase that can move into that review builds. A board with no such pull request review phase has no pull request loop: pull requests are filed as their own cards elsewhere. Completion metrics count entries into the board's first terminal phase. Closes and merges move a card only where the project's intake routes send it; a card no route takes stays put.

Keep the remaining limits explicit: `factory-ui` still uses built-in stages and roles. Existing integration defaults do not automatically route events to a custom board.

## Change a built-in handler

Integrations always run their built-in event handlers: they take no `rules` option, and passing one throws. Decide which items become cards and where they go with intake routes (for example `item.labels contains factory`). To replace Work's board-owned behavior, write your own board under the `work` key with `factory.upsertBoard(board, { projects: 'all' })` at every startup (see [Preserve the public shape](#preserve-the-public-shape)). A stored board is data: it can't declare handlers, so it can't add tool-result (`tools.<tool>.onResult`) or event rules. Behavior that no longer fits is dropped and listed in the board's `problems`.

Before changing a built-in handler:

1. Find and read it: GitHub handlers live in `src/integrations/github/default-rules.ts`, Linear handlers in `src/integrations/linear/default-rules.ts` (read them to understand behavior; a deployment can't replace them), and Work's declaration (its phases) in `src/boards/work.ts`. Custom handlers live in their installed definitions.
2. Decide whether the replacement must preserve part of that behavior explicitly.
3. Use only fields exposed by the typed context. Do not reach into Factory storage or raw webhook payloads.
4. Return `undefined` to allow the ingress with no decision, or return a typed rejection or bounded structured decision.
5. Give every effect decision a stable `idempotencyKey` derived from immutable ingress identity.

## Version changes

Set an explicit, deployment-owned `configVersion` on `MastraFactory`. Change it whenever rule behavior changes. It is recorded in transition audit event metadata and the session kickoff header; it must not be used as event identity or added to ingress deduplication keys.

## Safety rules

- Keep handler work within the five-second evaluation budget.
- Treat rule callbacks as trusted deployment code, not repository-provided code.
- Keep rejection reasons short and safe to persist and display.
- Never expose credentials, storage handles, worktree paths, or raw webhook payloads to handlers.
- Trust GitHub actors only after server-side permission resolution. Only `write` and `admin` are trusted; failures are untrusted.
- Request follow-up transitions through `FactoryRuleDecision`. Never mutate stage storage directly.
- Defer skill, message, notification, and linked-item effects. Never execute them inside evaluation.
- Keep causal transitions bounded and include a stable idempotency key.

## Verify the change

1. Add or update focused tests for the replaced leaf and its unaffected siblings.
2. Test `undefined`, accepted, and rejected paths when they apply.
3. Run the narrow Factory rule tests and package typecheck.
4. Run the Web build to confirm the skill and deployment output are packaged.
5. Summarize the leaf replaced, behavior retained or removed, version change, and commands run.

Do not weaken tests or bypass the transition service to make a policy work.
