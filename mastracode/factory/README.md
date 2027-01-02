# @mastra/factory

`@mastra/factory` is the reusable backend for Mastra Software Factory. It owns Factory storage domains, routes, rules, integrations, sandboxes, and Factory-specific agent behavior.

Put React code in [`factory-ui`](../factory-ui/README.md), host wiring in [`web`](../web/README.md), and shared agent-controller behavior in [`sdk`](../sdk/README.md).

## Installation

```bash
npm install @mastra/factory
```

## Usage

Provide a configured `FactoryStorage` backend.

```typescript
import { MastraFactory } from '@mastra/factory';
import type { MastraFactoryConfig } from '@mastra/factory';

export function createFactory(storage: MastraFactoryConfig['storage']) {
  return new MastraFactory({ storage });
}
```

## Documentation

A host application calls `MastraFactory.prepare()`, constructs its `Mastra` instance, and then calls `MastraFactory.finalize()`. The `new Mastra(...)` expression must remain in the host entry file so Mastra's deployer can detect and bundle it. The implementation in `mastracode/web/src/mastra/index.ts` is the canonical host example.

`prepare()` initializes the Factory-owned resources needed before Mastra is constructed. `finalize()` connects those resources to the completed host, including Factory routes, integrations, storage-backed behavior, and agent-controller features. Consumers should keep frontend concerns in `factory-ui` and host-specific environment or deployment wiring in `web` rather than adding them to this package.

### Work items and board items

Factory stores provider facts separately from board activity:

- A **work item** stores provider-independent identity, title, and parent linkage in `factory_work_items`.
- A **source** stores provider identity, key, URL, state, labels, and author in `factory_work_item_sources`. A work item can have several sources; Factory-native work items have none.
- A **board item** tracks Factory's board, stages, sessions, revision, and process metadata in `factory_board_items`. Trust stamps such as `authorTrusted` and `factoryAuthored` stay here, not on the source.

Storage returns a `Card` that joins these records. Read sources from `card.workItem.sources`; read Factory process state from placement fields such as `card.acceptedAt`, `card.plansPreapprovedAt`, and `card.metadata`. A provider-only refresh updates the source's revision without changing the board item's revision, so it doesn't invalidate a pending stage move. Changes to any of these records invalidate the board list cache.

```typescript
import type { Card } from '@mastra/factory';

function summarizeCard(card: Card) {
  return {
    id: card.id,
    key: card.workItem.key,
    title: card.workItem.title,
    state: card.workItem.state,
    labels: card.workItem.labels,
    author: card.workItem.author,
    board: card.board,
    stages: card.stages,
  };
}
```

Each work item has one board item. Factory's card-to-card parent link is `parentBoardItemId`. Provider sub-issue ancestry is not populated into `card.workItem.parentWorkItemId`; migrated work items leave that field null. Existing card IDs, comments, subscriptions, run bindings, and `/work-items/:id` URLs stay unchanged. The work item gets its own ID. For one release, work-item API responses also retain the legacy top-level title, external source, and merged metadata fields.

`GET /web/factory/projects/:id/work-items` lists a project's cards. Pass `sessionId` to list only the cards holding that session and the cards related to them: a card's parent and children, and a pull request with the card whose session branch it was pushed from. Repeat `sessionId` to list several sessions' cards. Pass `scope=sessions` to list the cards holding any session and the cards related to them, without naming the sessions; it can't be combined with `sessionId`. Pass `started=false` to list the cards holding no session, most recently updated first: `limit` sets how many are sent (20 unless given, 50 at most), `q` keeps the cards whose title, key, number or source id contains every word in it, in any case, and `total` in the response counts every card that matched, sent or not. `started=false` can't be combined with `scope` or `sessionId`, and `q` is accepted only with it. Repeat `source` (up to 100 values) to list the cards filed from those sources, each named by its source id or its URL, whatever sessions the cards hold; it can't be combined with `started`, `scope` or `sessionId`. Repeat `workItemId` (up to 100 values) to list the cards with those ids and no other, whatever sessions they hold; an id no card has is left out, so asking for one card that was deleted answers 200 with an empty list. It can't be combined with `source`, `started`, `scope` or `sessionId`. A query the route can't answer gets a 400, never the whole board. Apart from `total`, the response has the same shape in every case.

The whole-board listing also returns a `cursor`, and each card carries `changedAt`, when it last changed. Send the cursor back as `since` to get only what moved since that read: `workItems` then holds the cards changed, `removedIds` the cards deleted, and `check` a value naming every card on the board and when it last changed, with the next `cursor`. A reader merges these into the board it kept, then compares `boardCheck` of its merged cards (exported from `@mastra/factory/work-items/board-check`) with `check`, and reads the board whole again when they differ. A `since` the server can't answer from is ignored, not refused, so the answer is the listing as it would be without it, with no `removedIds`: a malformed cursor, a board that returned no `cursor`, or a listing narrowed by `sessionId`, `scope`, `started`, `source` or `workItemId`.

Two reads answer questions about a project's cards without listing them. `GET /web/factory/projects/:id/work-items/starters` counts the cards on the default board that each new-session starter would act on: cards whose run failed, pull requests with changes requested, pull requests waiting for review (with when the oldest was opened), triaged cards waiting on a person, untriaged cards, bugs with no plan, the label with the most cards not started, and stale pull requests. Failed runs are read from the 50 newest run decisions, as on the cards. `GET /web/factory/projects/:id/work-items/activity?since=<ISO 8601 instant>` returns how many cards the project has, and when cards were created and completed from `since` on; a missing or malformed `since` is a 400. Its answer carries an `ETag`: ask again for the same `since` with `If-None-Match`, and an answer that did not change comes back as a 304 with no body.

Two more reads serve a board without sending every card. `GET /web/factory/projects/:id/boards/:boardKey/phases` returns one entry per phase of the board in `phases`, in the board's order: `phase` is its id, `total` counts the cards in it, and `cards` names the first of them as `{ id, version }`. `version` names the card's body: it is another value whenever anything in the body is, including a change that leaves `changedAt` as it was. `limit` sets how many each phase names (50 unless given, 200 at most), `window=<phase>:<count>` (repeatable) names more cards of one phase, and `item=<card id>` asks for one card wherever it lies: the answer names it in `item` as `{ id, version, places }`, where `places` gives each phase the view lists it under and its `position` there (how many cards the phase lists before it), and `cards=true` sends its body. No phase names more cards for it, so the answer is the same size for the oldest card of a phase as for the newest. `places` is empty when the search or filters leave the card out, and `item` is absent when the board does not hold the card. `sort` is `recent` (latest entry into the phase first, the default), `recent-mine` (the cards the signed-in user last moved into the phase first), `created-newest` or `created-oldest`. `q` keeps the cards that answer every word in it: a word is found in the card's title, key, number or source id, or in the key of a pull request attached to it, or names the card's id or one of its branches whole; a number or key with its `#` or `!` (`#12`, `acme/app#12`) is read whole, so it never finds `#123`, while bare digits (`12`) find every number holding them; a pasted link finds the card carrying the issue or pull request it names (by its key, so `/files`, a comment anchor or the link's case change nothing, and a pull request attached to an issue's card finds that card), a link to a repository or project finds the cards it holds, and a link to a Factory card finds that card. The `started=false` card list reads `q` the same way; `label`, `source`, `linearProject`, `teammate`, `author`, `assignee`, `reviewer` and `worked` (all repeatable) keep the cards matching every field given. `boardTotal` counts the board's cards whatever the search and filters, `matchingTotal` the cards matching them, a card in two phases once. `related` names the cards related to a named card that no phase names, the first `limit` of each card's, and `relatedTotal` counts them all. Pass `cards=true` to also receive the body of every named card in `workItems`, each with its `version`; without it, read the cards whose `version` differs from the copy you kept with `GET /web/factory/projects/:id/work-items?workItemId=<id>`, which sends each card with its `version` too. A card in none of the board's phases is counted in the first one. A malformed parameter is a 400 `invalid_phases_query`; a board the project doesn't have is a 404; a `window` for a phase the board doesn't have is ignored. `GET /web/factory/projects/:id/work-items/filter-options` returns what a board can be filtered by, over every card of the project: `labels`, sorted; `people`, each person a source names as author, assignee or requested reviewer, as `{ id, name, source }`; and `actorIds`, the Factory users who filed, moved or started a card. Both answers carry an `ETag`; send it back as `If-None-Match` and an unchanged answer is a 304.

Two reads serve the sidebar's sessions without sending every session and every card holding one. `GET /web/factory/projects/:id/session-rows` returns the rows of one view of the project's sessions, built on the server: one row per card for a card's sessions (`cardSessionIds` names them all; `children=true` lists the others under the row in `childRows` instead), and one row per session a person or Slack started. Each row carries its `session`, its `status` (`waiting`, `working`, `initializing`, `idle` or `done`), the card it works on, and the card's pull or merge request. `sort` is `activity` (the default), `updated` or `created`; `groupBy` is `none` (the default), `board`, `status` or `owner`; `owner` is `all`, `mine` or `owner:<user id>`; `status` and `updated` (`24h`, `7d` or `30d`) keep the matching rows; `source` keeps the rows that start in one place: `board:<board id>` for that board's cards, `user` for sessions a person started, `slack` for those Slack started, the same keys `groupBy=board` groups under. `groups` lists the groups holding a matching row, in the order their first row sorts, each with its `key`, its `total` and its first 5 `rows`; `window=<group key>:<count>` (repeatable, 500 at most) lists more of one group. `pin=<session id>` (repeatable) lists sessions before every other one of their group, and `open=<session id>` keeps that session's row listed in its group however deep it lies, with its place in `openIndex`. `total` counts every row, `matching` the rows the filters keep, and `boards` and `owners` name every board and person some row has, whatever the filters. `GET /web/factory/projects/:id/session-activity` returns which sessions are running or waiting on a person's answer, each card's status as its row in `session-rows` shows it in `cardStatuses` (only cards neither idle nor done), the cards one of whose sessions is coming up, running or parked on a person in `sessionHeldCardIds` (no other run may start on those), and how many of the cards in `cardStatuses` are working or waiting. Every write that changes either answer sends a frame on the project's feed, whichever replica made it: read again on a frame. Both carry an `ETag`; send it back as `If-None-Match` and an unchanged answer is a 304. A malformed `session-rows` parameter is a 400 `invalid_session_rows_query`.

#### Migration and dry run

Factory keeps the legacy `work_items` table and copies each card into the new tables. Before it starts serving, it copies only open cards. Done and canceled cards are copied in the background afterwards and appear on the board shortly after startup. While that runs, opening a card, or receiving a Linear, Jira, GitHub, GitLab, or incident.io event for it, copies that card on demand, so a reopened issue keeps its original card. Board lists, such as the Done column, fill in as the background copy progresses.

Once the background copy finishes, Factory records it, and later startups skip the copy. A card that an older Factory version changes in the legacy table afterwards is recopied at the next startup. Unchanged legacy rows are no-ops. Deleted board items have tombstones so a later startup doesn't resurrect them. A legacy row whose source conflicts with another card ID, or that was edited on both sides, is skipped rather than preventing startup; the copy still counts as finished.

Each copy pass logs one summary line with its counts and up to ten skipped card IDs with their reasons, for example `[factory] work item split (background pass): 9,837 cards checked, 0 copied, 106 recopied, 9,581 unchanged, 0 deferred, 150 skipped — <id> (Split board item changed after migration); … and 140 more`. A pass that runs longer than ten seconds also logs a progress line every ten seconds. When startup completes, Factory writes `[factory:timing] boot <n>ms` to stderr, regardless of the log level. Reconcile skipped card IDs before retiring the legacy data; comments and subscriptions linked to a skipped ID won't have a visible card until the conflict is resolved.

For a database that has not cut over yet, inspect the migration without switching storage by setting this environment variable before starting Factory:

```bash
MASTRA_FACTORY_WORK_ITEM_SPLIT=dry-run
```

Dry-run mode is only for pre-cutover databases. Once any split board items exist, startup fails in dry-run mode rather than serving stale legacy rows. Before cutover, dry-run mode logs the planned copies and keeps reads and writes on the legacy table. Remove the variable and restart to perform the migration and switch to the new tables. Normal operation doesn't write back to the legacy table, so rolling back to an older Factory version hides cards and changes created after cutover.

During mixed-version deployments, a changed legacy row is recopied only while its split records still match the migration baseline. Conflicting split-side edits are skipped and logged rather than overwritten. Legacy claim values remain inert and are not copied into split storage. Avoid simultaneous writes from old and new versions during the cutover.

### Health metrics

Factory can send health metrics through `mastra.metrics` (so through whatever observability exporter the Mastra instance has; on Mastra Platform that's added for you). They're off by default: every record counts towards observability usage, so you turn on only the groups you want.

See [Health metrics](https://factory.mastra.ai/configure/metrics) for what each metric means, its unit, and how to read it when Factory is slow.

```ts
new MastraFactory({
  // ...
  metrics: {
    groups: ['process', 'postgres', 'sandbox', 'session'], // or 'all'
    intervalMs: 60_000, // default 60s, minimum 15s
    maxRecordsPerMinute: 500, // default 500 per process
  },
});
```

Env vars override the code option:

| Variable                      | Meaning                                                                    |
| ----------------------------- | -------------------------------------------------------------------------- |
| `FACTORY_METRICS`             | `all`, `0`/`off` (turns metrics off), or a list such as `sandbox,intake`   |
| `FACTORY_METRICS_INTERVAL_MS` | How often gauges are sampled and aggregated timings are sent (min 15000)   |
| `FACTORY_METRICS_MAX_PER_MIN` | Most records sent per minute per process; the rest are dropped and counted |

A group that's off does nothing: no timers, no probes, no connections, no records. Unknown group names are logged once at boot.

| Group      | Series (all prefixed `mastra_factory_`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `process`  | `event_loop_delay_ms{stat}`, `event_loop_utilization`, `gc_ms{kind=major\|incremental}`, `process_memory_bytes{kind=rss\|heap_used\|heap_limit}`, `process_heap_utilization` (heap used ÷ limit, 0 to 1), `process_cpu_cores` (cores used across all threads, can exceed 1; compare with `process_cpu_limit_cores`), `process_cpu_limit_cores`, `process_uptime_ms`                                                                                                                                                                                                                                                                                                                            |
| `postgres` | `db_pool{pool,state}`, `probe_duration_ms` / `probe_failures_total` for `db_<pool>` (a pool that closed its idle connections opens one for the probe, so its duration can include connecting), `db_sessions{state}`, `db_longest_ms{kind}`; the statements that used the most time are logged every 10 minutes when `pg_stat_statements` is installed (other users' statements need the `pg_read_all_stats` role)                                                                                                                                                                                                                                                                              |
| `redis`    | `probe_duration_ms{component=redis}`, `redis_memory_bytes{kind=used\|max}` (`max` only when `maxmemory` is set), `redis_memory_utilization` (used ÷ `maxmemory`, only when set), `redis_clients`, `redis_evicted_keys_total`, `redis_stream_backlog{topic,kind}`; only with `RedisStreamsPubSub`, and only the probe on a cluster                                                                                                                                                                                                                                                                                                                                                              |
| `sandbox`  | `sandbox_ready_ms{kind=first\|resume,outcome}` (a sandbox start, from the first request to the end of the onStart hook, so the provider plus repository setup; failures included), `sandbox_wait_ms{kind,outcome}` (how long the first caller other than the eager start waited for it), `sandboxes_starting` and `sandbox_start_oldest_age_ms` (starts in flight, sent every interval), `sandbox_start_ms{sandbox_provider,outcome}`, `sandbox_start_failures_total{sandbox_provider,cause}` (sent as 0 once a sandbox has been created), `sandbox_phase_ms{phase,outcome}`, `sandbox_command_ms{step,outcome}`, `sandbox_recreated_total{kind}`, `sandbox_retired_total`, `sandboxes_active` |
| `session`  | `session_first_output_ms{turn=first\|later,outcome=ok\|no_output,first=text\|reasoning\|tool_call}`: how long a message sent to an idle session waits for the model's first output of any kind, so it includes waiting for the thread, building tools, memory and the model's own time to first token. `turn=first` is the first run since the process loaded the session; `outcome=no_output` is a run that ended before the model said anything (no `first` label). A message sent while a run is in flight joins that run and isn't timed                                                                                                                                                   |
| `intake`   | `intake_events_total{source,outcome}` (`committed` and `error` sent as 0 for each configured GitHub or Linear integration), `intake_replayed_total{source,kind}` (committed GitHub discovery repairs, including permission changes), `intake_sweep_failures_total{source,kind}` (sent as 0 once discovery starts), `intake_last_sweep_age_ms{source,kind}` (counted from discovery startup; no series means discovery has not started for that kind in this process)                                                                                                                                                                                                                           |

Counts and timings are aggregated in the process and sent once per interval: a counter is one record per series, a timing is `stat=avg|p95|max` on its `_ms` series, which is always in milliseconds, plus a `<name>_count` series with the number of observations (for example `sandbox_ready_ms_count`). Those stats are per interval and per process: p95 values can't be averaged across intervals or processes, so chart the worst p95 per time bucket, use `max` for the worst case and `_count` to weight averages. `event_loop_delay_ms` has the same shape, where `event_loop_delay_ms_count` is the number of delay samples. Every duration is in milliseconds. Event counts and timings are sent before gauges, so the cap drops gauges first. Records past the per-minute cap are dropped and counted in `mastra_factory_metrics_dropped_total`. Labels only take values from fixed lists; IDs, paths and repository names are never sent.

Every record has a `service` label read from `MASTRA_WORKERS`: `api` when it's `false`, `worker` when it's set to anything else, `all` when unset. On a split deployment (API plus worker service) the database-wide and Redis-wide stats (`db_sessions`, `db_longest_ms`, slow statements, `redis_memory_bytes`, `redis_clients`, `redis_evicted_keys_total`, `redis_stream_backlog`) run only on `worker`, so they aren't reported twice. `intake_last_sweep_age_ms` only advances on the process that ran the sweep, so take the minimum across processes.

### Product telemetry

Factory records `factory_web_activity` in Mastra's existing PostHog project for users signed in through the default `mastra-studio` auth provider. The browser sends only a known page category and an activity type to the authenticated `/web/telemetry/activity` endpoint. The server adds the verified account and deployment context.

| Property                              | Meaning                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| `activity`                            | `page_view` for a visible screen, or `interaction` for pointer/keyboard activity |
| `page`                                | A bounded category such as `work`, `review`, or `settings`; never a URL          |
| `platform_user_id`, `platform_org_id` | Opaque IDs from the authenticated platform account                               |
| `platform_project_id`                 | `MASTRA_PROJECT_ID`, when configured                                             |
| `platform_hosted`                     | Whether a nonempty `MASTRA_DEPLOYMENT_ID` is present                             |
| `deployment_id`, `platform_region`    | `MASTRA_DEPLOYMENT_ID` and `MASTRA_PLATFORM_REGION`, when configured             |
| `schema_version`                      | `1`                                                                              |

The person ID is `factory:platform:<user ID>`, consistent across local and hosted servers. This does not merge existing CLI or platform analytics profiles. A local server can have a platform project ID and use platform services while `platform_hosted` remains `false`. Non-platform hosting includes both local and other self-hosted servers; this event does not distinguish them.

Count unique people per day for visitors, and filter to `activity = interaction` for engaged users. Group by `platform_project_id` for project adoption. Interaction events are limited to once per minute per mounted browser app, and the server caps captures at 60 per minute per account/organization per process. Hidden tabs do not capture activity, and there is no background heartbeat. These are best-effort usage signals, not a record of successful product actions.

To disable collection, set this on the Factory Server:

```bash
MASTRA_TELEMETRY_DISABLED=true
```

`1`, `true`, and `yes` are accepted, ignoring case and surrounding whitespace. Older servers without the explicit capability do not receive browser telemetry requests. Custom auth providers are outside this initial measurement scope until they have a stable identity namespace. No names, emails, tokens, prompts, input values, raw URLs, session replay, or anonymous browser identity are collected by this event. Account IDs are identifiable account data, not anonymous data.

### Work items, sources and board placements

Factory separates the work (`factory_work_items`) from external facts (`factory_work_item_sources`) and placement/process state (`factory_board_items`). A work item can have several sources. A pull request or merge request that belongs to an issue already on Work is attached to that issue's card as another source instead of getting a card of its own (see [One card for an issue and its pull requests](#one-card-for-an-issue-and-its-pull-requests)). The first source stays the card's primary source, so the card keeps the issue's title, state, labels and branch. Native cards have no external source. Sources are deduplicated per organization, project, provider and external ID, not claimed across projects. Board placements do not acquire, adopt, look up or release claims.

The split migration preserves legacy card IDs for comments, subscriptions, runs and URLs. It never rewrites the legacy `work_items` table. Board placements store `triage_type`, `accepted_at`, `autonomy_armed_at` and `plans_preapproved_at`; the existing consent and plan-grant rules apply to them unchanged. The unused `claim_key` column stays only in legacy storage and is never copied into the new tables. A deterministic legacy fingerprint detects changes even when an older replica does not update `updated_at`; conflicting newer split-side changes are reported rather than overwritten.

Board placements store `comment_count`, maintained by the comments domain's recount after creates, edits and soft deletes. Card reads, transitions and session cleanup do not load comment rows. Recounts invalidate the board-list cache without changing the placement revision or `updated_at`. The migration copies the legacy count; its first recount can correct that baseline. `feed_activity_at` remains an internal stale-recount guard and is not returned on `Card`.

There is no dual-write rollback: an older Factory version sees the legacy snapshot, not cards created or changed after cutover. Operators must inspect migration reports for skipped IDs before retiring old replicas.

### Stored boards

Each project's boards live in its database, and the stored row is the board.

- **Factory's boards**: the built-in Work board and the boards you pass to `new MastraFactory({ boards })` (app boards). Factory stores each in a project once: when the project is created, and in existing projects the first time a process loads them, which includes the preload at startup. Work goes only into a project that has no boards yet: a project that already holds a board, such as one your app wrote with `factory.upsertBoard()`, gets no Work from Factory. A project created now (the create call onboarding makes) gets Work without a Triage phase: Intake, Planning, Building, Review, Done and Canceled. Every other project, including one created on an older release that stores its boards only now, gets Work with Triage, as Factory always stored it, and resetting Factory's Work restores Factory's built-in Work, with Triage if Factory first stored the project's Work with it (an app's `work` board upserted with `projects: 'all'` resets to the app's; one upserted only to named projects resets to Factory's). Add Triage back in Settings › Work board if you want it. The project keeps a key's board from then on. A Factory release or an app change never rewrites it (except through a [board migration](#board-migrations)), and a board the project deleted is not stored again. A key you add later is stored once in every project that hasn't had it. The retired Review board is never stored. A project that still has open cards on it, and no board of its own under `review`, is served the code Review board, read-only (see [The retired Review board](#the-retired-review-board)).
- **The project's own boards**: boards an admin created through the boards API, or that an app wrote with [`factory.upsertBoard()`](#writing-a-board-into-projects).

A project's boards are the Work and app boards in code order, followed by the others. The catalog, card creation through the API and Factory tools, transitions, the dispatcher, phase runs and the attention views all read that list. Existing apps need no change.

**Data model.** A stored board has a `key` (the ID cards reference as `board`), `name`, optional `description`, and ordered phases. A phase has a `key` (the stage ID), `name`, optional `description`, `kind`, and for working phases `runner` (`{ skill?, context?, instructions?, goal? }`), `autoStart`, `autoStartWhen`, `exitTool` (`{ id, autoApprove?, autoApproveWhen? }`) and `tools`, plus `nextPhases`. The first phase is the initial phase and must be `resting`. Saved boards pass the same checks `defineBoard()` applies, with the same messages. A phase's behaviour is exactly these fields (see [Phase runners, automatic starts and exit tools](#phase-runners-automatic-starts-and-exit-tools)): every working phase, on any board, starts its `runner` on entry. A board under a key no code board uses has no code behaviour besides that: no transition policy, tool rules or event rules.

`nextPhases` on a stored board: leaving it out (or `null`) on a resting or working phase allows moves to every other phase, `[]` allows none, and a terminal phase allows none unless it lists some.

**Editing the Work board and app boards.** The catalog and `GET …/boards/:boardKey` report each board's `source` (`builtin`, `app` or `stored`) and `editable` (`true` for every board but the retired Review board, which a project still using it is served read-only). `PATCH` replaces the project's board. Factory serves the stored fields with the board-level code behaviour of its key attached: tool and event rules and the transition policy. No code runs when a card enters or leaves a phase: what a phase starts is its stored runner, so an edited runner is what runs.

What code behaviour depends on stays fixed, and an edit that changes it is refused with `422 code_behaviour`, listing every conflict:

- Every phase the code declares stays, with the same `kind`, and the code's initial phase stays first.
- Every move the code board allows from a phase stays in its `nextPhases`. Code makes those moves itself: a merged or closed pull request moves its card to Done or Canceled, and integration rules move cards between phases. You can add moves. The boards API reports these moves per phase as `codeBehaviour.<phase>.requiredNextPhases`.

Everything else can change: names and descriptions, every runner field (skill, context, instructions and goal), `autoStart` and `autoStartWhen`, the exit tool and its approval, phase `tools`, added `nextPhases`, the order of phases after the first, and new phases.

**When Factory's definition changes.** A project keeps the board it stored, so a newer Work default or a changed app board doesn't reach it on its own. `POST …/boards/:boardKey/reset` with `expectedRevision` rewrites the board to Factory's current definition for its key (Work or an app board) at the next revision; revisions never go back, so a client holding an older revision is refused.

**Boards that no longer fit the code.** A Work or app board is served even when it has fallen out of step with a newer release's code, with the code behaviour that still fits it. The board's tool rules always stay; its event rules and transition policy need every phase the code declares. A move Factory's code makes that the board's `nextPhases` don't allow is reported too; when code makes it, the move is refused (and retried until its attempts run out), and the card stays where it is. Each dropped behaviour is reported in the board's `problems`, for example `Board "release" runs without its code event rules (…): phase "testing" isn't stored.` or `Board "work" doesn't let phase "planning" move cards to "execute", so Factory's code can't make that move.` A board stored under an app board's key that the app stopped defining is served as one of the project's own boards.

Creating a board under a built-in or app board's key is refused with `409 code_board`, and so is deleting the Work board, whose code rules run by its key; reset it instead. App boards can be deleted like the project's own; Factory doesn't store them again, and `factory.upsertBoard()` brings one back.

**When a board isn't stored.** If storing Factory's boards in a project fails, the boards it couldn't store aren't served, the catalog reports `Board "<key>" isn't stored in this project yet; Factory stores it on the next load.`, and `GET …/boards/:boardKey` answers `404 board_not_found`; the project's next load tries again. Factory serves code boards itself only for every project when the boards storage could not start, and on a replica that has not loaded a project yet, until its first load.

#### Board migrations

A release that changes what Factory's own boards need can carry a board migration: a one-time change to the project's stored copy that fills only fields still holding the value Factory stored before, so every field a person edited stays as they left it. Each project gets each migration once, on its first load after the upgrade; the keys applied are recorded on the project's board version row in the same transaction as the write, so concurrent replicas apply it once, and a field a person later sets back to an old default is never rewritten. A migration writes the board at the next revision as `factory` and logs one line per project naming the fields it filled. A fresh project is stored with the current board and records the migration without a change.

`work-phase-runners-v1` gives a project's Work board the runners of this release, field by field per phase: `runner`, `exitTool`, `tools`, `autoStart`, `autoStartWhen` and `nextPhases`. A field is filled only while it equals what earlier releases stored (for example Triage's runner `{ context: 'triage' }`); `nextPhases` only when the stored list is the old one exactly and every added phase is on the board; a runner is filled part by part (its `skill` and `goal` when unset, its `context` while it is the old default), so instructions a person wrote stay. A Building runner whose moves a person narrowed gets the skill without the goal. The migration runs only on Factory's own Work board, never on an app board under the `work` key. A phase the board no longer has, or holds as another kind, is left alone. An `autoStart` of `false` reads the same as unset, so Review's becomes `true` even where an admin had set it to `false`.

#### Writing a board into projects

`factory.upsertBoard()` writes a board definition into projects after `prepare()`: each named project (or all of them) that has no board under its key gets it, and each one that has it, edited or not, has it replaced at the next revision. Run it after `prepare()` at every startup to ship your boards: with `projects: 'all'`, a project that has no boards yet when it first loads (one created later, during onboarding, or one that never loaded) gets the board too, before Factory's own, so a project that gets your `work` board never gets Factory's Work beside it. Factory only adds Work to a project with no boards. That lasts for the process, which is why it runs at every startup; a project that already has boards is changed only by the call itself. The board is checked once, as the boards API checks it, each replacement passes the checks an edit does (cards in a removed phase refuse it with `phase_in_use` there), and each write is audited as `factory.board.created` or `factory.board.updated` by `system:factory`. It returns the projects it stored the board in, the ones it replaced it in, and the ones that already had it unchanged. A refused board throws `BoardWriteError`, whose `code` is the boards API's error code (`invalid_board`, `unknown_agent`, `unknown_model_pack`, `unknown_skill`, `code_behaviour`, `phase_in_use`, `project_not_found`, or `board_in_use` when the key is `review` and [the retired Review board](#the-retired-review-board) still has an open card in a project). Projects are written one at a time and the call stops at the first one that refuses. The projects written before it keep the board, so move or finish what was refused and run the call again. A board under a new key has no code behaviour; an app board's key keeps the app board's, so it also brings back an app board a project deleted.

```ts
const bugs = {
  key: 'bugs',
  name: 'Bugs',
  phases: [
    { key: 'reported', name: 'Reported', kind: 'resting', nextPhases: ['fixing'] },
    { key: 'fixing', name: 'Fixing', kind: 'working', runner: { context: 'work' }, nextPhases: ['fixed'] },
    { key: 'fixed', name: 'Fixed', kind: 'terminal' },
  ],
} satisfies StoredBoardInput;

const factory = new MastraFactory({ storage });
await factory.prepare();
const { inserted, updated, unchanged } = await factory.upsertBoard(bugs, { projects: 'all' });
```

**Editing rules for stored boards.**

- Board and phase keys never change. Renaming changes `name`. Any phase may become the first phase, as long as it is `resting`.
- Removing a phase, or changing its `kind`, while cards sit in it is refused with `409 phase_in_use` and the count per phase. Deleting a board that has cards is refused with `409 board_in_use`. Factory never moves cards for you, except the retired Review board's when a board takes its key (see [The retired Review board](#the-retired-review-board)). A card created between the check and the write can still land on a removed phase; it then shows as an unsupported item until it is moved.
- A runner skill that does not exist is refused (`422 unknown_skill`), and so is a runner agent the project does not have (`422 unknown_agent`), which in a `MastraFactory` is any agent but `code-agent`. A runner model naming a pack the project's runs don't share is refused too (`422 unknown_model_pack`), and so is any runner model where the project shares no packs. A review skill outside the `review` context is saved with a warning in `problems`. A skill that disappears later never stops a board from loading; it shows in the catalog's `problems`.

**Replicas.** Each board write replaces the project's board version. The replica that wrote it sees the change at once; other replicas notice within a second, the next time they touch that project.

**Integrations.** Integration event rules and reconcilers read the project's boards, including stored boards. A project's [intake routes](#intake-routes) decide where new cards land; pull requests opened for existing cards can attach to those cards on their current boards. Every card move goes through the transition service, which checks it against the project's boards.

**Routes.** All need project membership; changes need an organization admin when auth is enabled, and are recorded in the audit log as `factory.board.created`, `updated`, `deleted` and `reset`.

| Method   | Path                                                            | Body                                                    | Result                                                                                                                                                                                             |
| -------- | --------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/web/factory/projects/:id/boards`                              | —                                                       | The catalog, with each board's `source`, `editable` and `problems`.                                                                                                                                |
| `GET`    | `/web/factory/projects/:id/boards/:boardKey`                    | —                                                       | The definition, `revision`, `source`, `editable`, `problems`, `codeBehaviour` (per phase: `requiredNextPhases`, the moves Factory's code makes from it) and `canEdit` (whether you may change it). |
| `POST`   | `/web/factory/projects/:id/boards`                              | The board, with `key`.                                  | `201` and the board. `409 code_board` for a code board's key, `409 board_exists` for a stored board's.                                                                                             |
| `PATCH`  | `/web/factory/projects/:id/boards/:boardKey`                    | The whole board without `key`, plus `expectedRevision`. | The board. Replaces every field. `422 code_behaviour` for an edit code behaviour can't honour.                                                                                                     |
| `POST`   | `/web/factory/projects/:id/boards/:boardKey/reset`              | `{ expectedRevision }`                                  | The board, rewritten to Factory's current definition at the next revision. `409 not_code_board` for the project's own boards.                                                                      |
| `DELETE` | `/web/factory/projects/:id/boards/:boardKey?expectedRevision=n` | —                                                       | `204`. `409 code_board` for the Work board.                                                                                                                                                        |

A stale `expectedRevision` is refused with `409 revision_mismatch`; reload the board and try again.

```bash
# Create a board.
curl -X POST "$FACTORY_URL/web/factory/projects/$PROJECT/boards" -H 'content-type: application/json' -d '{
  "key": "bugs",
  "name": "Bugs",
  "phases": [
    { "key": "reported", "name": "Reported", "kind": "resting" },
    { "key": "fixing", "name": "Fixing", "kind": "working", "runner": { "context": "work" } },
    { "key": "fixed", "name": "Fixed", "kind": "terminal" }
  ]
}'

# Rename its Fixing phase: read the board, change it, send it back with its revision.
curl "$FACTORY_URL/web/factory/projects/$PROJECT/boards/bugs" > bugs.json
jq '.board | { name, description, icon, phases: (.phases | map(if .key == "fixing" then .name = "Patching" else . end)), expectedRevision: .revision }' bugs.json \
  | curl -X PATCH "$FACTORY_URL/web/factory/projects/$PROJECT/boards/bugs" -H 'content-type: application/json' -d @-

# Let Work's Planning start, and approve its plan, on its own for cards labelled effort:low.
curl "$FACTORY_URL/web/factory/projects/$PROJECT/boards/work" > work.json
jq '.board | { name, description, icon, expectedRevision: .revision, phases: (.phases | map(if .key == "planning" then
  .autoStart = true
  | .autoStartWhen = { operator: "AND", conditions: [{ field: "item.labels", operator: "contains", value: "effort:low" }] }
  | .exitTool = { id: "submit_plan", autoApprove: true, autoApproveWhen: .autoStartWhen }
  else . end)) }' work.json \
  | curl -X PATCH "$FACTORY_URL/web/factory/projects/$PROJECT/boards/work" -H 'content-type: application/json' -d @-

# Put Work back to Factory's default.
curl -X POST "$FACTORY_URL/web/factory/projects/$PROJECT/boards/work/reset" -H 'content-type: application/json' \
  -d "{\"expectedRevision\": $(curl -s "$FACTORY_URL/web/factory/projects/$PROJECT/boards/work" | jq .board.revision)}"
```

Admins can make the same edits in the Factory UI under **Settings → Boards**, which also creates boards (from a Backlog → Doing → Done starter or a copy of an existing board), edits and deletes the ones the project created, and is reachable from **New board** in the sidebar and **Edit board** on a board.

### Migrating from `defineBoard()`

`defineBoard()` and the `boards` option of `MastraFactory` are deprecated: write board definitions into projects with [`factory.upsertBoard()`](#writing-a-board-into-projects), or manage them through the boards API. Nothing breaks: each project stores the boards you pass once, Factory serves them from its rows with the code behaviour the board declares, and a later code change reaches a project only through reset. Factory logs once per process:

```text
[Mastra Factory] MastraFactory({ boards }) and defineBoard() are deprecated: boards live in the database, and each project stores these definitions once. Write board definitions into projects with factory.upsertBoard(), or manage them through the boards API; see the README "Stored boards" section and mastra-ai/mastra#28920.
```

`includeDefaultBoards` is deprecated and ignored, with a warning logged once: Factory adds its Work to a project only on the first load that finds it with no boards, and a project that has any keeps what it has. Two cases get no Work from Factory: a project an app's `upsertBoard(board, { projects: 'all' })` reached first (it gets the app's boards instead), and a project Factory already stored Work in once: Factory never adds it a second time (Work itself can't be deleted, only reset). To run your own Work board, write it under the `work` key with `factory.upsertBoard(board, { projects: 'all' })` at startup (see below).

Using only the built-in boards logs nothing. A board that cards reach only through the API, the Factory UI or Factory tools, and that needs no policies or rules, can move off code: write its definition under a new key into projects with `factory.upsertBoard()`, move its cards, then stop passing the code board. Keep passing a board while it needs code behaviors.

Removing `defineBoard()` still needs code behaviour that stored boards can reference by name, and integrations that read each project's boards. That work is tracked in [mastra-ai/mastra#28920](https://github.com/mastra-ai/mastra/issues/28920).

### Board lifecycle rules

A phase starts work only through its stored `runner` (see [Phase runners, automatic starts and exit tools](#phase-runners-automatic-starts-and-exit-tools)); no code runs when a card enters or leaves a phase. Work is installed automatically with Mastra's preferred defaults; no rule configuration is needed. `defineBoard()`, which is deprecated but still works, declares a custom board's phases with the same fields:

```typescript
import { MastraFactory } from '@mastra/factory';
import type { MastraFactoryConfig } from '@mastra/factory';
import { defineBoard } from '@mastra/factory/boards';

const releaseBoard = defineBoard({
  id: 'release',
  name: 'Release',
  initialPhase: 'backlog',
  phases: {
    backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['notes'] },
    notes: {
      name: 'Release notes',
      kind: 'working',
      runner: { context: 'writer', skill: 'release-notes', instructions: 'Keep it short.' },
      nextPhases: ['done'],
    },
    done: { name: 'Done', kind: 'terminal' },
  },
});

export function createFactory(storage: MastraFactoryConfig['storage']) {
  return new MastraFactory({ storage, boards: [releaseBoard] });
}
```

**`onEnter`, `onExit` and an `outcomes` map are ignored.** Earlier releases let a code board's phases run source-specific `onEnter` and `onExit` handlers and name moves with an `outcomes` map (`{ approved: 'build' }`). `defineBoard()` still accepts these fields, so existing boards compile, but no handler runs: a phase starts its `runner.skill` instead, and a map outcome's target only stays one of the phase's allowed moves. A list of outcomes (`[{ key, label, to }]`) is the current form. Factory logs once per board:

```text
[Mastra Factory] Board "release" uses deprecated fields: phases.notes.outcomes map → nextPhases, or a list of outcomes. They still work but will be removed in a future release. It also declares phases.notes.onEnter, which are ignored; use runner.skill to start a phase's run.
```

To migrate, move each handler's skill into the phase's `runner.skill` (its prompt into `runner.instructions` or the skill), put card context the handler read into the skill (agents get it from the [`factory-work-item` signal](#the-factory-work-item-signal)), and list outcome targets in `nextPhases`. A handler that refused a move becomes a `transitionPolicy` rejection (`nextPhases` is the only limit on where a card may go).

To replace Work, write your board under the `work` key with `factory.upsertBoard()` at every startup, after `prepare()`. It replaces the Work board every existing project stored, at that row's current revision, so edits people made to Work in Settings are discarded each time it runs; a project created later gets yours instead of Factory's. Work's code rules still attach by the key, so for now a board stored under `work` must keep Work's code phases and moves: Intake stays first, and Intake, Planning (`planning`), Building (`execute`), Review (`pr-review`), Done and Canceled keep their kind and every move Work makes between them, or `upsertBoard` refuses it with `code_behaviour`. Names, runners, exit tools, start conditions, added phases and added moves are free; boards under any other key have no such limit. Upserted with `projects: 'all'`, resetting it restores your board as this process last upserted it, not Factory's Work, and Factory's one-time Work migrations don't run on it once registered (registration happens in `upsertBoard`, after `prepare()` loaded existing projects, so a migration a new release adds can run once on the stored `work` row during `prepare()`; your `upsertBoard` call right after writes your board back over it); an upsert to named projects registers nothing, so those projects reset to Factory's Work and get its migrations. Start from `workSeedWithTriage()`, Work as existing projects store it, and edit it. Keep Triage while any project may have cards in it: `upsertBoard` refuses (`409 phase_in_use`) to drop a phase that holds cards, and with `projects: 'all'` that stops the call partway, after earlier projects were already replaced. To drop Triage, move its cards out first. A project created now has no Triage and gains it from this board. For example, renaming Planning, auto-starting it and adding a Blocked phase:

```typescript
import { Mastra } from '@mastra/core/mastra';
import { MastraFactory, workSeedWithTriage } from '@mastra/factory';
import type { StoredBoardInput } from '@mastra/factory';

// Work with Triage, as existing projects store it. Dropping Triage fails while cards sit in it.
const work = workSeedWithTriage();
const ourWorkBoard: StoredBoardInput = {
  ...work,
  phases: [
    ...work.phases.map(phase => {
      // Free: names, runners and start conditions.
      if (phase.key === 'planning') {
        return {
          ...phase,
          name: 'Plan',
          autoStart: true,
          runner: { ...phase.runner, instructions: 'Follow docs/planning.md.' },
        };
      }
      // Free: added moves.
      if (phase.key === 'execute') return { ...phase, nextPhases: [...(phase.nextPhases ?? []), 'blocked'] };
      return phase;
    }),
    // Free: added phases.
    { key: 'blocked', name: 'Blocked', kind: 'resting', nextPhases: ['planning', 'execute', 'canceled'] },
  ],
};

const factory = new MastraFactory({ storage });
const mastraArgs = await factory.prepare(); // prepare() runs once: keep its result
await factory.upsertBoard(ourWorkBoard, { projects: 'all' });
export const mastra = new Mastra(mastraArgs);
await factory.finalize();
```

Passing a board with the `work` ID in `boards` throws: Work is always installed, so store yours under its key instead. Cards stored before board tracking resolve to `work`, and some runtime and UI behavior is keyed to those IDs, including Work issue intake and triage, the review-requested filter, and funnel metrics. Keep the built-in phase names and contexts in a replacement unless you intend to change that behavior.

**Preferred intake behavior:** By default, every integration arrival lands in its routed board's initial phase—Intake for Work—and does not start or suggest a run. This includes GitHub, GitLab, Linear, Jira, and incident.io. An [intake route](#intake-routes) can file new cards straight into another phase, such as Triage, whose runner then starts (on its own when the phase's `autoStart` or `autoStartWhen` allows it). Trusted maintainer requests to review a GitHub pull request with no existing card file it directly in Work's Review.

There is no global rules object. Every rule has one owner: boards own their phases (runners, topology, exit tools), tool-result rules, and how their cards react to integration events; integrations own their default event handlers. The runtime only executes rules.

### Closing cards when their source closes

When a tracked GitHub, GitLab, Linear, or Jira issue, incident.io follow-up, Vanta vulnerability or Dependabot alert closes, the project's [intake routes](#status-events-move-existing-cards) decide where its card goes, as they do for a merged or closed pull request. The integrations make no move of their own: a card no route takes stays where it is. Work's default routes send completed sources to Done and canceled ones to Canceled; add routes on `work_item.closed`, `pull_request.merged` and `pull_request.closed` for any other board. A close never moves a card already in a terminal phase. A board that still declares `sourceClosed` fails to load, with a message saying to add a route instead.

### Board engine

The board engine decides how a card moves across its board. A person's move, the chat move tool, a new card's placement, a run start, an agent's move or review verdict, and a tool-result rule are all requested from the engine; none of them call the transition service directly. Every engine commits each move through the transition service, with every board check, and the decision dispatcher runs the work the move queues. Provider events and rule decisions are queued as decisions first; the dispatcher requests their moves from the same engine when it runs them. A card filed without a transition (re-filed by a reconcile pass, or moved to another board when an intake route changes) is requested as a placement, which runs no phase rules.

Factory runs boards on `createWorkflowBoardEngine` unless the `boardEngine` option names another engine. The option receives the transition service, work item storage and the board registry, and returns the engine. `createDispatcherBoardEngine`, the engine Factory defaulted to before, still works, but it is deprecated and will be removed in a future release; the first Factory in a process that picks it logs a warning:

```typescript
import { MastraFactory, createDispatcherBoardEngine } from '@mastra/factory';

// Deprecated: drop `boardEngine` to run on the workflow engine.
const factory = new MastraFactory({
  storage,
  boardEngine: createDispatcherBoardEngine,
});
```

A custom engine implements `requestMove(request)`, which answers with the board's verdict (`accepted` or `rejected`), `requestPlacement(placement)`, which answers `moved`, `unchanged` or `skipped`, and `runEnded(binding, engine)`, which Factory calls when a run of a session bound to a card ends `complete`. `runEnded` decides whether the run's phase ended: Factory's engines move the card by the outcome its session reported (or its exit tool's success) and answer `true`, or answer `false` when the card holds no outcome. It can be called twice for one run end and must move the card once. `engine` is the engine Factory holds; Factory's engines request the run's move through it, so an engine that wraps one of them sees that move in its own `requestMove`. One move can be requested more than once under the same `ingress.identity`, possibly concurrently: an agent's tool result asks right away, and the dispatcher replays the queued decision later. A custom engine must answer every repeat with its first verdict for that identity, except a `stale` refusal. To observe every move while keeping the default behavior, including this guarantee, replace `requestMove` on the engine `createWorkflowBoardEngine(context)` returns and hand that engine back, so Factory still finds its workflow, sweep and adoption members (a person's move the engine settles later goes through `requestMove` too):

```typescript
import { MastraFactory, createWorkflowBoardEngine } from '@mastra/factory';

const factory = new MastraFactory({
  storage,
  boardEngine: context => {
    const engine = createWorkflowBoardEngine(context);
    const requestMove = engine.requestMove.bind(engine);
    engine.requestMove = request => {
      audit(request);
      return requestMove(request);
    };
    return engine;
  },
});
```

`createWorkflowBoardEngine`, the default, runs each card on a `factory-board` workflow run of its own, with run id `factory-board:<card id>`. The run starts on the first move asked of the card, applies each one in turn, and suspends between them until the card's next input. A run end reaches it as the move its outcome makes, requested through the engine Factory holds. Each move still commits through the transition service, so board checks, hooks and phase starts behave as with the dispatcher engine. `MastraFactory` registers the workflow with the host's Mastra, which stores the runs. Call it with options to change its deadlines:

```typescript
import { MastraFactory, createWorkflowBoardEngine } from '@mastra/factory';

const factory = new MastraFactory({
  storage,
  boardEngine: createWorkflowBoardEngine({ deadlines: { runningMs: 12 * 60 * 60 * 1000 } }),
});
```

A card's run takes its card from its run id, and a resume carries only an input id. The move itself and its answer stay in the process that asked for it, so the run stores nothing but its id and the card's state, and a run started or resumed through Mastra's workflow API, which the engine didn't ask for, moves nothing. The process that asks for a move applies it, so this engine runs workflows on the default engine only. A move must not wait on another move of the same card, since that card's inputs are applied one at a time. A Factory host answers 404 for Mastra's workflow routes on an engine's workflows (`/api/workflows/factory-board` and everything under it): the runs belong to no one organization, and the engine drives them in process. The host's built-in MCP endpoint, which reads workflow runs too, leaves those workflows out.

The card's run also records what the card is doing, and `describe` reads it back:

```typescript
const doing = await boardEngine.describe?.({ workItemId });
// { state: 'probing', phase: 'execute', probes: 1, lastOutcome: 'advance' }
```

| State               | The card                                                                           |
| ------------------- | ---------------------------------------------------------------------------------- |
| `resting`           | Sits in a resting phase until someone moves it.                                    |
| `awaiting_start`    | Sits in a working phase whose run waits for a person to start it.                  |
| `running`           | Has its phase's run queued or going.                                               |
| `probing`           | Had a run end without an outcome; the phase runs once more.                        |
| `awaiting_approval` | Has a session waiting on a person's answer: a submitted plan, or a held tool call. |
| `needs_attention`   | Was given up on: no run follows until someone acts. `reason` says why.             |
| `terminal`          | Sits in a terminal phase.                                                          |

`phase` is the phase the state was recorded in, `probes` counts the runs that ended there without an outcome, and `lastOutcome` is the last outcome a run ended a phase with. The record holds nothing else: no actor, organization or card content. `describe` answers nothing for a card no input was asked of yet. A run end told more than once counts once, and the count starts over when the card changes phase. Only an end the dispatcher follows up, or a host reports with `startAgain`, counts: with another run the card is `probing`, and that run asks the agent for the outcome its last run didn't report ("Your last run ended without reporting how this phase ended…", naming the exit tool) instead of starting the phase over, and when it gives the phase up, after its second run or because an earlier failure spent its attempts, the card is `needs_attention`. A person's chat turn with the card's session ends a run too, and changes nothing unless it reported an outcome. Only a phase that names how it ends, with a goal or an exit tool, is run once more; a run that ends without an outcome in any other working phase leaves the card `awaiting_start`. A person starting a waiting run isn't an input yet, so the card says `awaiting_start` until that run pauses or ends.

A failed attempt at the phase's run reaches the card's run too, which decides whether the phase runs again: after 1 second, then 2, 4 and 8 (doubling up to a minute), up to 5 attempts. The dispatcher starts the next attempt when the card says; for a run a host started (`executePhaseKickoff`), the engine opens the phase kickoff again itself, and the host gets each attempt after the first with `resume: true`. The card's run counts the attempts in `attempts`, and the last one (attempts spent, a failure that can't be retried, or a board rule refusing the move the run reported, on its first attempt) leaves the card `needs_attention` with `failure` set to the failure's code and `reason` to its fixed label, such as `Agent run ended in error` or `A board rule refused the run's move: the board refused the move`. The error's text stays on the decision record. A failure told more than once counts once, and the count starts over when the card changes phase.

When a person presses Stop on a card's session, the card stays in its phase and is `needs_attention` with reason `Stopped by a person.`, until someone starts the phase again (Start enters it again, and the card is `running`). The card's run doesn't record who stopped it. A Stop of a session with no run going changes nothing, even while the card's run waits out a retry or is queued: that run still starts.

A `running` or `probing` card has a deadline, `deadlineAt` (epoch ms): 6 hours of running, 30 minutes of probing, kept while the card stays in that state of the same run of its phase; a run started again in the phase gets its own. Every Factory process sweeps the board runs once a minute and asks each card past its deadline what happened. A run that ended unseen, because the process that watched it died, is told as a run end: the card moves by the outcome its agent reported, or, since a sweep starts no run, it is `needs_attention`, as it is when a board rule refuses that outcome (with the refusal as its `failure`); so is a card whose probe ended unseen. A move that keeps finding the card changed under it is tried again by the next sweep. A card a sweep can't settle (it was placed outside its phase without its run hearing, or no session works its phase) is looked at again 30 minutes later. A kickoff the engine was to open again for a host's failed run, but didn't (its process stopped first), is opened by the sweep a minute after it was due. A run still going past its deadline that the dispatcher holds no decision for (none to start, watch or retry) is stopped, and the card is `needs_attention` with `failure` `run_overdue` (`Agent run is overdue`); one another process runs is left to that process and looked at again later. A probe is a full run of the phase, so a probe still going past its deadline gets the running window once (past that one too, it is overdue), and a phase run the dispatcher still has a decision for, to start, watch, retry or take over from a dead process, is left to it, however long past its deadline. Each card's run checks the deadline it's asked about is still its own, so several sweeping processes act once. Shutdown waits up to 10 seconds for a sweep going to finish. Pass `createWorkflowBoardEngine({ deadlines: { runningMs, probingMs } })` as `boardEngine` for other windows.

The card's details show what its board run records (`GET /web/factory/projects/:id/work-items/:workItemId/run-state` answers `{ runState }`, or `{}` on an engine that records none): the state, phase, probes, attempts, last outcome and, for `needs_attention`, the reason. A card whose phase run failed shows that reason on the board in place of the generic failure. Each time a card comes to need attention, its audit trail records `factory.work_item.needs_attention` with the phase, reason, failure code, probes and attempts, under Factory or the person who stopped it, and the card's activity shows it. Register that action in WorkOS Audit Logs before the mirror accepts it.

An engine that keeps such a record may implement these optional members: `describe(card)`; `runPaused(binding, 'approval')`, which Factory calls when a session's run stops for a person's answer; `runFailed(seat, failure)`, which the dispatcher calls with `{ code, attempt, terminal, decisionId, runKey }` for each failed attempt but a run that ended without an outcome, or one whose card has since moved on, before it settles the attempt. It answers `{ retryAt }` or `{ retry: false }`, and the dispatcher queues the next attempt or gives the run up as it says; an answer of nothing (an engine that leaves retries to the dispatcher, or a failure of a run that isn't the card's) keeps the dispatcher's own policy, the same 5 attempts and backoff. A host reporting the failure of a run it started passes `startAgain: { bindingId }` too, and the engine opens the kickoff on that binding again when the run retries, naming the failure by the kickoff's key whatever key the host gave the attempt. A host reports every end of a run it started that didn't fail or stop through `runEnded` with `startAgain: { attempt }`, the attempt its kickoff was on, whatever the run reported: an outcome that moves the card moves it, one that keeps the card in its phase ends the board's run there, and an end without an outcome, on a phase whose runner names a goal or an exit tool, opens the kickoff again for one more run, which reaches `executePhaseKickoff` with `ping`, the message to send the agent instead of the kickoff (on any other phase the card waits for its next start). The second such end leaves the card needing attention. Reporting a completed run through `applyPhaseOutcome` alone tells the board nothing when its outcome keeps the card in place, so the run stays counted as going. An end of an attempt a later one took over from changes nothing. A dispatcher with `executePhaseKickoff` needs an engine that implements `runFailed`; `runStopped(stop, by?)`, which Factory calls once a person's Stop of a session bound to the card ended a run going on it, with who stopped it when someone is signed in (`stop` is the seat with `runKey`, the key of the phase run decision the stopped run was started by; the card's run keeps the key of the run its last move queued, so a Stop or failure told after the card was started again, naming the run before, leaves the new run alone, as does a failure told after a move that queued no run, or an earlier attempt told after a later one, or a retryable failure told after the card already needed attention (a Stop, say), and a Stop with no phase run decision going on the card is not told); `runRetried(retry)`, which Factory calls when a person retries a failed phase run decision (the same seat-with-`runKey` shape as a Stop), so the retried run gets the attempts a first run gets; and `sweep(now, engine)`, which every Factory process calls once a minute. A seat is the card and the role whose run it was: `{ orgId, factoryProjectId, workItemId, role }`. The dispatcher engine implements none of them.

Once the engine gives up, the card is `needs_attention` until a person acts, whatever the failure, including one no retry fixes. A person re-entering the phase (a board's **Retry**, a `reenter: true` card action) starts a new run of the phase with a new decision: its attempts count from 1 and the retry policy applies again, and a late failure of the run given up on changes nothing. That run continues the session's work when the phase runs a skill: in process, its kickoff asks the agent to resume the skill; on a host, `executePhaseKickoff` gets `resume: true` from its first attempt, since its decision is a re-entry. A phase that runs a plain prompt sends that prompt again on the session's thread. `resume` is also set on every attempt after the first. Two re-entries asked at the card's same revision start one run.

On a workflow board, a person's move wins over a run. When someone drags a card whose phase's run is going into another phase that runs work, the engine stops the card's runs the way Stop does, waits up to two minutes for them to end, and then commits the move. When a run is still going after that, another Factory process holds it, or it runs in a private session of someone else, the move is refused with `card_busy` and the run is left as it is: a person stops only the runs of sessions they may drive. A move to a terminal phase, such as Cancel, stops the run the same way, and commits even when the run can't be stopped, as it always did. Moves the board would refuse anyway, moves to a resting phase, and moves to another board stop nothing. The dispatcher engine still refuses such a move with `card_busy`.

Deleting a card ends its run. Factory tells the engine through the optional `cardDeleted(card)`; the workflow engine answers the inputs asked before the delete, then deletes the card's `factory-board` run.

A custom engine reaches the card's runs through `context.runs` (`inFlight`, `stop(card, { userId })` for the person who moves the card, and `parked({ ...card, role })`, whether the card's session in that context (the phase's `runner.context`) holds a run parked on a person's answer), which Factory fills in.

A deployment that upgrades from the dispatcher engine (the default before this one) or switches an existing Factory to `createWorkflowBoardEngine` has open cards no board run holds. After boot, Factory adopts each one in the background through the engine's optional `adopt(card)`: the card's run starts at the card's board and phase, in the state the card is in, without moving it. A card in a working phase is `running` when the dispatcher has its phase run, or a phase kickoff on the session of the phase's role, queued, leased, waiting to retry or held by a host whose run hasn't ended (`pending`, `leased`, `retry` or `running`; the run is then named by the kickoff's key) or a run is going on it, `awaiting_approval` when one of its sessions holds a run parked on a person's answer (a submitted plan, say), and `awaiting_start` when its run waits for a person's Start (`proposed`) or no run is queued. A card in a resting phase is `resting`. Cards in a terminal phase, and cards whose run already records them on the board and in the phase they're in during the current engine era, are left alone, so a second boot, or two processes adopting at once, adopts nothing new; a card the first boot failed on is taken on by the next. The walk reads every board run in one query, through the engine's optional `holdsWhereTheyAre()`, and where every card sits in one more, and asks `adopt` only of the cards those records don't hold; `adopt` reads the card's run again before it writes. A project's own card list is read only for a project with a card stored the retired Review board's way. The walk repeats every five minutes, so a card a replica still on the dispatcher engine moved during a rolling deploy is taken on again. Retaken cards keep the moves and run ends their run already heard. Adoption only reads decisions, bindings and sessions: the dispatcher keeps starting, watching and retrying the runs. A card adoption fails on, or a project whose cards can't be read, is logged and the rest go on; shutdown adopts no further card.

Switching back to the dispatcher engine leaves every card in its stage and its decisions as they are, and the board runs' records stay stored, but nothing updates or shows them: a card waiting on approval, or a probe's count, is no longer tracked. Factory keeps one engine era (`factory_board_engine_era`): a boot whose engine keeps board-run records or not, unlike the last, starts a new one, and every record is stamped with the era it was written in. Picked again later, the workflow engine takes every open card on afresh, since no record from before the switch back is trusted. The first era a deployment enters on the workflow engine counts records written before eras as its own, so upgrading a deployment already on it keeps its cards' records. Each adoption walk takes up the deployment's current era, so processes booted in different eras agree within one walk, and an input that leaves a record unchanged leaves its era unchanged too.

A board move can be answered before it settles. An engine that has the optional `submitMove(request)` takes the move on after its first checks and settles it later. The workflow engine checks that the mover is a person, the card's revision matches and the board allows the move; a move that fails one of these is answered at once, with the same `409` or `422` as before. For a move it takes on, `POST /work-items/:id/transition` answers `202` with an `inputId`:

```json
{ "inputId": "0c0f6c3e-6f0b-4b5e-9a0f-3d0e3f3b0a51" }
```

The move's answer follows on the project's feed stream (`GET /feed-events`) as a `move` event that names the same `inputId`, either `{ "inputId", "status": "accepted" }` or `{ "inputId", "status": "rejected", "code", "reason" }`. The board shows the card as moving until that event arrives, and shows the reason when the move was refused. The dispatcher engine has no `submitMove`, so on it the route still answers `200` with the result.

A custom engine that runs on workflows of its own lists them under `workflows`, and `MastraFactory` registers them the same way.

### Board tool-result rules

A board may react to a tool result produced inside one of its seats. Declare handlers under `tools`, keyed by tool name:

```typescript
import { defineBoard } from '@mastra/factory/boards';
import type { BoardToolResultRuleHandler } from '@mastra/factory/boards';

const shipIt: BoardToolResultRuleHandler = context => {
  if (context.result.status !== 'success' || context.item.stages[0] !== 'backlog') return;
  return { type: 'notify', idempotencyKey: `${context.ingress.id}:shipped`, title: 'Release shipped' };
};

const releaseBoard = defineBoard({
  id: 'release',
  name: 'Release',
  initialPhase: 'backlog',
  phases: {
    backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['done'] },
    done: { name: 'Done', kind: 'terminal' },
  },
  tools: { ship_it: { onResult: shipIt } },
});
```

The handler receives the bound item, actor, board, tool name, normalized result, and `configVersion`, and returns one decision or `undefined`. Tool names follow the identifier rules for decision roles; `onResult` must be a function and the leaf may contain nothing else. Violations are `BoardDefinitionError`s at definition time.

The default Work board declares no tool rules: Planning's exit tool `submit_plan` holds the card until the plan is approved, then `factory-plan` moves it to Building (see [Phase runners, automatic starts and exit tools](#phase-runners-automatic-starts-and-exit-tools)), and the builder opens the change request itself (on a board with a self-review phase, `factory_self_review` opens it when the self-review approves). Rules resolve from the installed board, so a replacement `work` board can declare its own `tools.<name>.onResult`. Resolution is fail-closed: a tool result on a card whose board is not installed, or whose board does not declare that tool, fires no rule. Other boards inherit nothing from Work even if they reuse its phase names.

### Board event rules

A board can declare how its own cards react to GitHub, GitLab, Linear, Jira, and incident.io events. Declare handlers under `events`, keyed by integration and then by event name:

```ts
import { defineBoard } from '@mastra/factory';

const deliveryBoard = defineBoard({
  id: 'delivery',
  name: 'Delivery',
  initialPhase: 'triage',
  phases: {/* ... */},
  events: {
    github: {
      pullRequestMerged: context => ({
        type: 'sendMessage',
        idempotencyKey: `${context.ingress.id}:verify-merge`,
        role: 'work',
        message: `Pull request #${context.pullRequest?.number} merged. Verify the work is complete.`,
      }),
      pullRequestCommentCreated: null,
    },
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

A board handler runs only for events bound to a card on that board. Events without a card yet — issue intake and filing a pull request's own card — always use the integration's handlers.

Integrations take no `rules` option, so the card's board decides. A board handler that returns a decision decides the event for that card. `null` switches the built-in handler off for cards on that board only; cards on other boards are unaffected. When the board has no handler for the event, or its handler returns nothing, the integration's built-in handler for that event runs as the fallback, if there is one (GitHub's `issueEdited`, for example, has none, so nothing happens), so card-independent defaults such as dismissing stale Factory reviews still apply. The stock Work behavior stays in the integration defaults and never acts on cards on other boards, so a custom board needs no board guards and no delegation to stock handlers.

Every integration rule context bound to a card carries `phase`: `{ id, kind, context?, nextPhases }`, describing what the card's current phase means on its board. `context` is the session context of a working phase (`role` carries the same value and is deprecated), `nextPhases` lists the phases the card may move to. `phase` is absent when the card sits in more than one stage or its board does not declare the phase.

Unknown integrations, unknown event names, and handler values other than a function or `null` are rejected by `defineBoard` with a `BoardDefinitionError`.

### Config version

`configVersion` is an operator-maintained deployment label. It is recorded in the metadata of transition audit events and in the session kickoff header (`Config: …`), and rule handlers receive it in their context. Nothing branches on it; it exists so an audit event can be traced back to the deployment that produced it. It defaults to `factory-config-v1` and must be a non-empty bounded string.

```typescript
new MastraFactory({ storage, configVersion: 'deployment-v2' });
```

**Migration:** The `rules` option, `FactoryRules`, `defaultFactoryRules`, and the `@mastra/factory/rules/defaults` subpath are gone. Passing `rules` throws at construction with a pointer to the replacements.

```typescript
// before
new MastraFactory({ storage, rules: defaultFactoryRules({ version: 'v2', overrides: { tools: { my_tool: { onResult } } } }) });
// after
new MastraFactory({ storage, configVersion: 'v2', boards: [defineBoard({ ..., tools: { my_tool: { onResult } } })] });
```

Contexts that carried `ruleSetVersion` now carry `configVersion`. To add a tool-result rule to Work, declare it under `tools` on the installed replacement `work` board.

### Where cards can move

Boards own two separate concerns: topology (`nextPhases`) declares which moves exist, and each working phase's runner starts the work on entry. `nextPhases` binds everyone: people dragging cards on the Factory board, agents calling `factory_transition_work_item`, and board rules. A move it does not list is rejected with `invalid_transition`. Staying in the same phase is always allowed.

The built-in Work board lists these moves (projects stored before new projects' Work dropped Triage also have Triage, entered from Intake and Planning, and leaving to Intake, Planning, Done or Canceled: a confirmed bug goes to Planning, any other open issue waits in Intake for a person):

| From     | To                                         | Why                                                                                                                                          |
| -------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Intake   | Planning, Review, Done, Canceled           | Never straight to Building: a plan comes first. Review takes a card that carries a pull request; Done is where a completed source closes it. |
| Planning | Building, Intake, Done, Canceled           | Into Building only through the approved plan (see `exitTool` below).                                                                         |
| Building | Review, Planning, Done, Canceled           | Review once the builder opened the change request; Planning again when the build shows the plan was wrong.                                   |
| Review   | Intake, Planning, Building, Done, Canceled | A card with a pull request: merged, closed, or set aside in Intake. A pull request's own card never reaches the builder's lanes.             |
| Done     | Review                                     | A review request on a finished pull request reopens its review.                                                                              |
| Canceled | Intake, Review                             | A canceled card is reopened in Intake; a reopened pull request goes back to Review.                                                          |

Work's Review phase is keyed `pr-review`: it reviews a card's pull request.

A pull request's own card only enters Intake, Review, Done and Canceled, and only a card that carries a pull request (its own, or one attached to an issue card) enters Review, for people too. An issue card with an attached pull request can still go back to Planning or Building for a fix; Intake leads to both Triage and Review and which one fits depends on the card, so this one rule stays in code (`workPullRequestCardRejection`). Planning ends with `submit_plan`, its exit tool: a plan waits for a person to approve it, and the approved plan moves the card to Building. Whether work is finished (no open pull request, no review asking for changes) is not checked by the board: the build instructions tell the agent when to move a card to Done. Intake is resting, so nothing runs on a card parked there; an agent in another session could still move it.

**Triage** (projects that have it). The triage agent sends a confirmed bug to Planning, an open non-bug back to Intake, and closures to Done or Canceled. A person moving the card on from Intake is the approval; Factory records no classification or acceptance, and that move removes the `status: needs approval` label from the GitHub issue. On boot, Factory moves any card left in Triage by the old classify-and-accept rule back to Intake, once.

**A board without an approval wait.** A board that should start work on its own says so in its triage phase's `runner.instructions` (for example `This board needs no approval before work starts.`). factory-triage then sends an open feature request, docs or maintenance item from a trusted author, that the repository would take on, to the phase a confirmed bug goes to (Planning on Work) instead of back to rest, and adds no `status: needs approval` label. Untrusted authors, questions and anything to close still rest or close as before. The agent's move starts the planning run without a person, whether or not that phase has `autoStart`: an agent's move consents to the runs it queues. Work's triage phase has no instructions, so Work keeps its approval wait.

**Labels on a new repository.** factory-triage and factory-build create each GitHub label they add (`status: needs triage`, `status: auto-triaged`, `status: needs approval`, `status: pending-close`, `effort:*`, `impact:*`, `severity:*`) when the repository doesn't have it, and add one label per call, so a missing label never costs the others.

**Migration:** `transitionPolicy` on `defineBoard()` is deprecated. It still runs for boards that set it, and `defineBoard()` logs one warning per board. Its context no longer carries a requested classification, and `triageType` and `accept` on an `allow` are ignored. Express the flow with each phase's `nextPhases` and `exitTool` instead:

```typescript
// before
transitionPolicy: context => {
  if (context.fromStage === 'backlog' && context.toStage === 'done') {
    return { type: 'reject', code: 'invalid_transition', reason: 'Build before closing.' };
  }
},
// after, on the backlog phase
nextPhases: ['build'],
```

The built-in Work and Review boards no longer declare a transition policy, so `workBoard.transitionPolicy` and `reviewBoard.transitionPolicy` are `undefined`. A board that wraps either one and calls its policy (for example `context => workBoard.transitionPolicy!(context)`) throws `transitionPolicy is not a function` on every transition, recorded as a `rule_error`. Drop the delegating call; keep only your own checks, or move them to `nextPhases` and `exitTool`.

Rule contexts still carry `acceptedAt`, deprecated: it is the stamp on older cards and `null` for cards since.

### Board phase semantics

Every phase declares what it _is_ with a required `kind`; `defineBoard()` and the boards API reject a phase without one.

- `resting` — the card is parked. A human move out of a resting phase arms autonomy; a move back into one disarms it. `initialPhase` must be resting: a card cannot arrive already seated or already finished.
- `working` — an agent carries the card. `runner.context` (same identifier rules as decision roles, default `work`) names the session context a human kickoff opens and the lane a rule-started run leaves rest for. Two working phases may share a context, and then a session; `phaseForContext` returns the first in declaration order.
- `terminal` — the card is finished. Entering it releases the sandbox and lets sweeps supersede stale decisions and revoke run bindings. `runner` is not allowed.

```typescript
const releaseBoard = defineBoard({
  id: 'release',
  name: 'Release',
  initialPhase: 'backlog',
  phases: {
    backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
    build: { name: 'Build', kind: 'working', runner: { context: 'release' }, nextPhases: ['done'] },
    done: { name: 'Done', kind: 'terminal' },
  },
});
```

Work declares `intake` resting; `triage`, `planning`, `execute` and `pr-review` (named Review, the independent review of a card's pull request) working; `done` and `canceled` terminal. Its working phases run on stored runners, which an admin can edit:

| Phase    | Runner                                               | Also                                                                                                                                                                      |
| -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Triage   | `factory-triage` in `triage`                         | Projects stored before new projects' Work dropped Triage. Investigates the issue; a card labelled `status: needs approval` gets a summary of the decision needed instead. |
| Planning | `factory-plan` in `work`                             | Exit tool `submit_plan`, never auto-approved; once the plan is approved the planner moves the card to Building.                                                           |
| Building | `factory-build` in `work`, as a goal (up to 20 runs) | Builds the approved plan, runs its gates and pushes, then opens the change request and moves the card to Review.                                                          |
| Review   | `factory-review` in `review`                         | Ends with `approve` (the card stays) or `request-changes` (an issue card goes back to Building; a pull request's own card stays).                                         |

Building grants `source_control_create_change_request` and `source_control_hand_off_change_request`, and Review grants `source_control_review_change_request` and `source_control_request_reviewers`, so the builder can't approve its own change request. Factory added Review's grant to stored Work boards whose Review granted no tools (`work-review-tools-v1`); a Review an admin gave tools keeps them. It runs once, so a Review whose tools were cleared before then gets the grant back.

The builder hands its work to Review with `source_control_hand_off_change_request`: it opens the change request from the pushed head, or, when Review sent the card back and the change request is still open, comments on it with what changed, the review points addressed and the checks run. Factory added the grant to stored Work boards whose Building granted `source_control_create_change_request` (`work-build-hand-off-v1`).

The review skills post their test results in a `## Factory test report` comment on the change request. Factory gives sessions no tool to publish a commit check; an app that wants one passes its own tool and builds it on `factory.reviewedChangeRequest()` (see [Mastra Connect and your own tools in sessions](#mastra-connect-and-your-own-tools-in-sessions)). Earlier releases had a per-project `reviewTestChecksEnabled` setting; `PATCH /web/factory/projects/:id` still accepts it for one release and ignores it.

#### Self-review is a board's choice

Work has no self-review phase: Building opens the change request itself. Self-review stays a capability any board can add. A working phase in the `review` context that grants `source_control_create_change_request` is the board's self-review phase ([the pull request loop on any board](#the-pull-request-loop-on-any-board)). There `factory-self-review` tests the builder's pushed branch before any change request exists and ends the phase with its exit tool, `factory_self_review`, which reports the outcome it names. Naming `approve` with a change request, the tool asks for approval unless the phase approves on its own, opens the change request from the session branch (through `source_control_create_change_request`, so the phase's grant applies; a direct call of that tool from the phase is refused, so the change request never skips the approval) and reports `approve`, which keeps the card until the pull request intake rule sees the change request and moves it to the board's pull request review phase. A declined approval is an error that reports nothing. `request-changes` sends the card back to the build phase with the findings, and on its third round of requested changes the skill names `park` instead, which sends the card to the board's first phase. The skill counts rounds from the `Outcomes in this phase:` line of the `factory-phase` signal; a person moving the card resets the counts. The build phase grants nothing, so it cannot open the change request itself; to skip self-review, remove the phase and grant the tool on the build phase (or nowhere).

```typescript
check: {
  name: 'Self-review',
  kind: 'working',
  runner: { skill: 'factory-self-review', context: 'review' },
  autoStart: true,
  autoStartWhen: { operator: 'AND', conditions: [{ field: 'item.pullRequest', operator: 'not_exists' }] },
  tools: ['source_control_create_change_request'],
  exitTool: { id: 'factory_self_review', autoApprove: true },
  outcomes: [
    { key: 'approve', label: 'Approved', to: 'check' },
    { key: 'request-changes', label: 'Changes requested', to: 'build' },
    { key: 'park', label: 'Needs a person', to: 'inbox' },
  ],
  nextPhases: ['build', 'inbox', 'pr'],
},
```

The build phase drops `source_control_create_change_request` from its `tools`.

Projects stored before Work dropped its self-review phase still hold the `review` phase (named Review) in their Work row, which is their board. The one-time migration `self-review-switch-v1` follows the project's retired self-review setting. A project that had it on keeps the phase and runs it as before. A project that had it off loses the phase and every move into it, on every stored board, unless the board's code declares the phase, cards sit in it, the build phase can't reach pull request review without it, or it is another phase's only move; then Factory keeps it and logs a warning. While cards from before the work-item split are still being copied, the migration waits for a later load. To drop a kept phase, edit the board: remove the phase and the moves into it.

The agent that finishes a card's work cleans up the source issue's status labels (removes `status: needs triage`, `status: auto-triaged` and `status: needs approval`, adds `status: pending-close` and posts a done comment) before it moves the card to Done; a merged pull request that closes the issue moves the card there through the intake routes. Done itself starts nothing: earlier releases ran that cleanup on every entry into Done, so an issue card a merge or a person moves to Done now keeps its labels and gets no comment. The definition exposes the derived helpers `phaseKind`, `isWorking`, `isTerminal`, `contextForPhase`, and `phaseForContext`.

A new pull request or merge request that belongs to a card already on a board that reviews pull requests (Work, or any board with a [pull request loop](#the-pull-request-loop-on-any-board)) is attached to that card (see below). One with no such card gets its own card in Work Intake or Review, as the intake routes decide. The card's Review action moves it into Work's Review phase (`pr-review`), where an independent reviewer runs `factory-review` in the card's `review` session; the skill follows the GitLab or re-review procedure the `factory-work-item` signal names for the card. A pull request's own card never enters a board's self-review phase. A pull request's own card only enters Intake, Review, Done, and Canceled; merging moves it to Done and closing it unmerged to Canceled.

#### One card for an issue and its pull requests

When Factory first sees a pull request (GitHub `pull_request.opened`) or merge request (GitLab `open`), it looks for a home card in the same Factory project and repository. The home card must be on a board that reviews pull requests, not in one of its terminal phases, and not a pull request's own card. Factory checks, in order:

1. **A pull request Factory opened for one of its cards** goes to that card, found by provenance or by the head branch matching the card's session branch. On GitHub the card must own an issue of its own: a GitHub card must be from the same repository, while a card whose issue lives in Jira, Linear or incident.io carries no repository to match against and is taken as it is. On GitLab, any card with an issue of its own (GitLab, Linear, Jira or incident.io). A card from the other forge never takes one (a GitLab card keeps only merge requests), and neither does a manual card, since the pull request would become its only source; its pull request gets a separate card. A card still in Building moves to the board's pull request review phase (on a board with self-review, that phase opens the pull request itself, so it has been skipped). A review request or `@<app> review` still sends it there.
2. **A pull request that closes an issue** links to that issue's card, whoever opened it and on whichever board the card sits, as long as the card isn't finished. Factory reads closing keywords from the pull request body or merge request description: `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`, `resolves`, `resolved`, and on GitLab also `implement`, `implements`, `implemented`, `implementing`. The target is `#N`, or `owner/repo#N` (`group/project#N`) naming the same repository. References to other repositories, links, and code spans don't count. If the pull request names several issues, it links to the first one with an unfinished card. Linking itself moves nothing: the card then gets a `pull_request.opened` event, and the card's board's [card-move rules](#status-events-move-existing-cards) decide whether it moves. The default rule, `Trusted pull requests take a waiting issue to Review`, moves a card still waiting in Intake with no pull request yet to Review when the pull request's author is trusted. A card further along stays where it is. Done and Canceled cards are finished, so a pull request for them gets its own card.
3. **Anything else** gets its own card, exactly as before.

An outside author's pull request links too, but is recorded on the card as untrusted (`untrustedPullRequests` in the card's metadata), and nothing runs on it until a person picks it: it is never the card's working pull request on its own, its pushes and review requests don't re-review it, and comments on it don't reach the card's sessions. Its opening, reopening, pushes, edits and review requests move the card only by a card-move rule that tests `pullRequest.trusted`: a rule that doesn't, such as an older project's "Pull requests go to Review" or one testing only `source.repository`, skips it. Its merge or close still moves the card like any other. Card-less pull requests are filed by intake as before. To work on it, a person makes it the card's working pull request with `PUT /web/factory/projects/:id/work-items/:workItemId/working-pull-request` (`{ "pullRequest": 17, "expectedRevision": 4 }`); the pull request must be linked to the card and open (`422 pull_request_not_linked`, `422 pull_request_not_open`), and a stale revision answers `409`. Picking it doesn't make its author trusted: `pullRequest.trusted` stays `false`. Linking only happens on first sighting: editing the body later doesn't move a pull request onto or off a card, and a replayed delivery doesn't attach it twice. A link made only in GitHub's sidebar isn't visible in the webhook, so that pull request gets its own card. The reconcile sweep doesn't carry the body either, so closing references are only read from live deliveries.

Any card that enters Work's Review (`pr-review`), or another board's pull request review phase, carrying a pull request starts the reviewer, whatever its own source. On a card with an attached pull request, the pull request's state lives on its own source, and the issue keeps its own; a reopened merge request is open on the card again. The card's working pull request is the one its sessions build on and its reviewer reviews: the one `openPullRequestNumber` names, otherwise the first trusted linked one. One that closed unmerged no longer counts, so the card falls back to its first trusted open pull request, never an outsider's. `openPullRequestNumber` names a pull request the card's own sessions opened, or one a person picked (its head is one of the card's session branches, or the branch Factory builds the card on). When that pull request closes, it moves to the card's next open one of its own, or clears, never to someone else's, so another person's pull request never switches off the builder's self-review or its own pull request. When the working pull request merges, the card moves to Done unless another working one is still open, in which case its session is told which one is out. When one closes unmerged, a card in Review with no open pull request left goes back to Intake. The reviewer checks out the pull request on its own branch (`factory/pr-<n>-…`, `factory/gitlab-mr-<n>-…`) in an untrusted checkout, never in the builder's session or branch.

#### The retired Review board

New projects get no Review board; Work's Review phase (`pr-review`) does its job. Nothing in the database is migrated. Whether an existing project keeps the board is decided per project when its boards and cards are read:

- **Still in use**: the project has at least one card stored on `review` that isn't in Done or Canceled. It keeps the Review board exactly as before: the board is served (read-only), its cards stay on it in their phases, Review and Re-review start the reviewer in its Reviewing phase, and merging or closing a pull request moves its card to Done or Canceled there. No card can be created on it. `/factories/:id/review` opens it.
- **Redundant**: every card stored on `review` is in Done or Canceled, or there are none. The board isn't served. Those cards read as Work cards (Intake, Done and Canceled are unchanged; `review` reads as `pr-review`), and the next normal write stores them on `work`. `/factories/:id/review` opens Work filtered to cards with a pull request. Once a project's last open Review card finishes, the board goes away; it never comes back.

`review` is a board key like any other. A project that stores a board under it, or an app that passes one in `boards`, has that board: it is listed and edited like the rest, it is served in place of the retired Review board, and the cards put on it are its cards in their stored phases, never read as Work. The cards the retired board left stored on `review` are not the new board's. The write that gives the project its board (a create, `factory.upsertBoard()`, or an edit of the seeded row below) stores their Work placement in the same transaction, with the old `review` phase as `pr-review`, so they stay where they were shown and the new board starts empty. While the retired board still has a card that isn't Done or Canceled, that write is refused with `409 board_in_use`; move or finish those cards first. An app board can't be refused, so when Factory stores an app's `review` board in a project, every card the retired board left there moves to Work, open ones included.

A project that ran an earlier release may also hold a stored `review` board row from when Review was seeded. While Factory wrote it and nobody edited it since, it is not a board of the project's own: the board catalog ignores it and its cards are the retired board's. Creating a board under `review` there writes the new board over that row, and editing the row (`PATCH`) makes it the project's board too; either way it is served from then on. Where the app defines a `review` board, Factory rewrites that seeded row to the app's definition on the project's next load, the one time it rewrites a stored board outside a migration.

Either way, new pull requests follow the project's intake routes, and the default `pull-requests` route files them on Work › Review, so nothing new lands on Review unless one of the project's own routes targets it. In a project whose Review board is redundant, a route that targets `review` stops matching and arrivals fall through to the next route. A board config or skill override for the retired board is ignored. For an existing install:

- A run in flight on an old Review card keeps its binding; its Reviewing phase runs its runner (`factory-review`).
- Pairs filed before this change (a pull request card plus the card that authored it) stay two cards and keep working.

Planning and Building on Work share the `work` session, so the builder keeps the planner's reasoning, branch and sandbox. A self-review phase, on a board that has one, runs in its own `review` session. When the planner moves the card to Building after its plan is approved, the build kickoff is queued onto the planner's own run, and the planner's run binding ends at that point: Factory tools it calls later in the same turn are rejected. When the builder moves a card back from Building to Planning, no new planning run starts; the builder keeps working in its run. When a person moves it back, Planning starts again, in the same `work` session. The old `plan` role still names Planning: a run requested or queued for `plan` starts Planning in a `plan` session, and the build then continues in that session. Cards planned before this change do the same.

Consent, kickoff seating, run-start lanes, terminal cleanup, and the closed-PR and issue sweeps all read the project's board; nothing name-matches phases. A board that reuses Work's phase names gets exactly what it declared. Persisted `board` is authoritative; rows without one are read as Work, and so are rows stored on the retired `review` board in a project that no longer uses it.

Unknown semantics fail closed. When the board is not installed or the phase is not declared: external-event transitions ask for consent, no sweep or cleanup treats the card as finished, and a rule-started run from rest with no lane for its role is rejected.

**Migration:** Existing `defineBoard()` calls must add `kind` to every phase. Working phases name their session context with `runner.context`.

```typescript
// before
phases: { backlog: { title: 'Backlog', next: 'done' }, done: { title: 'Done' } }
// after
phases: {
  backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['done'] },
  done: { name: 'Done', kind: 'terminal' },
}
```

**Remaining limitations:** `factory-ui` still renders the built-in stage and role pipeline.

#### Card sandboxes

Each session context a card uses (`triage`, `work`, `review`, or a custom board's `runner.context`) is its own session with its own sandbox, so a card can hold one sandbox per context. Factory stops a context's sandbox as soon as the card no longer needs it:

- **Leaving a context.** When a move takes the card out of the last phase of a context into a phase that runs in another context (or none), Factory stops that context's sandbox, for example Triage → Planning stops the triage sandbox. Moves within one context stop nothing: Planning → Building keeps the `work` sandbox running. A run still in flight on the left session in this process, such as the agent whose own tool call made the move or a person chatting in it, keeps the sandbox until it ends, and Factory stops it then unless the card is back in that context.
- **Finishing.** Entering a terminal phase stops every sandbox the card holds. A Factory process that never opened a sandbox stops it by identity through the configured sandbox provider, so a card finished on any replica stops its sandboxes.
- **Coming back.** Stopping keeps the session, its branch and its files. A card that comes back to a context (PR review → Triage) resumes the same sandbox: E2B resumes the paused VM, Docker restarts the container, and the local sandbox reuses its directory. Platform sandboxes are not stopped remotely; they idle out under the environment's policy and the next run reattaches.

Stopping is best-effort: a committed move never fails because a sandbox did not stop, and a card moved again before the stop runs keeps its sandbox. Deleting a session still destroys its sandbox. A session whose sandbox stops is also unloaded from server memory, see [Unloading idle sessions](#unloading-idle-sessions).

#### The pull request loop on any board

Nothing in Factory's runtime reads Work's board key or phase keys. Each part of the issue → build → self-review → pull request → review → merge loop is found by what a board's phases declare, so a board you create in the UI, through the API or in code runs the same loop under its own key and phase names:

| Part                 | The phase that plays it                                                                                                                                                                                                                                                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull request review  | The first other working phase in the `review` context with an outcome that keeps the card in it. A pull request's own card is reviewed there, a pull request attached to an issue card is reviewed there, its outcomes record the review of the pull request, and a push, a review request or `@<app> review` re-enters it.                                          |
| Self-review          | The working phase in the `review` context that grants `source_control_create_change_request`; when several do, the one ending with `factory_self_review`, then one ending with `source_control_create_change_request`, else the first. It reviews the builder's pushed branch before any pull request and approves by opening it, so the build phase grants nothing. |
| Build                | A working phase outside the `review` context that can move into the pull request review phase. A pull request the card's session opens moves it from here into review, and requested changes send the card back to the build phase the review's outcome names.                                                                                                       |
| Triage               | On a board whose working phases move into a review, the first working phase in neither the review context nor the build phase's context. A `status: needs approval` label holds a card only in a resting phase or here.                                                                                                                                              |
| Completed / canceled | The board's first and second terminal phases. Merges and closes move a card only where the project's routes send it. Completion metrics count entries into the completed phase.                                                                                                                                                                                      |

A board with no pull request review phase has no pull request loop: a pull request is never attached to its cards. Pull request feedback and merge notices go to the card's authoring session: Factory records the runner context of the session that pushed to or opened the change request on the card (a review session never counts), and falls back to the card's most recent session outside the `review` context. The `factory-phase` signal gives the bundled skills what they route by: each arrow on its `Outcomes:` line names the phase's name, key and kind (`resting`, `working, <context> context`, `completed`, `canceled`), and, once a phase of the board grants `source_control_create_change_request`, a `Opening change requests:` line says whether this phase opens them or which phases do. A `Phase tools:` line names the other tools this phase grants, and a `Tools Factory refuses in this phase:` line names the tools other phases of the board grant, with those phases. Skills never assume Work's keys. The board catalog sends no loop parts: a client reads the phases.

### Phase runners, automatic starts and exit tools

Boards and phases take `name` and an optional `description`. A phase lists the phases a card may move to in `nextPhases`. A working phase can also declare:

- `runner` — `{ agentId?, model?, skill?, context?, instructions?, goal? }`. The runner is the only way a phase starts work: when a card enters the phase, from any source and including a card filed straight into it, Factory starts `skill` in the `context` session. `context` names the session the phase runs in (defaults to `work`); phases that share a context share a session. When the agent moves its own card into another phase of its context, that phase's `skill` still starts: its kickoff is queued onto the agent's run. Moving a card back into the phase it is in (a re-entry, such as a re-review after a push) supersedes the run in flight and resumes the skill. `skill` names a built-in Factory skill or one of your app's skills (see [Skills for custom boards](#skills-for-custom-boards)); a phase without one starts nothing. The kickoff names the card only by its URL (or title, quoted as untrusted data when an outside author wrote it); the agent reads everything else from the [`factory-work-item` signal](#the-factory-work-item-signal). `instructions` (up to 1,000 characters) are added to the kickoff. `agentId` names the agent that works the phase and defaults to `code-agent`, the only agent Factory runs (see [Agents on a phase](#agents-on-a-phase)). `model` names the pack or the single model the code agent runs the phase on instead of the default pack (see [The model a phase runs on](#the-model-a-phase-runs-on)).
- `runner.goal` — `{ objective, maxRuns? }`: the run pursues `objective` (up to 2,000 characters) as a Mastra goal. Factory stores it on the session's thread as the run starts, with the session's model as judge, and after each run the judge decides from the objective text and the latest messages whether the work is done, should continue (Factory starts another run, up to `maxRuns`, 1–50) or is waiting for a person. Waiting leaves the goal active and the card in its phase; the next message a person sends resumes it, and a skill asks people with `ask_user`, which parks the run in Factory's attention view. When `maxRuns` runs out, the goal pauses and the card stays: resume it from the session or move the card. When the card leaves the phase, by anyone, Factory marks the goal done. The judge sees only the objective and the latest messages, so state the done and waiting criteria in the objective. Work's Building pursues the approved plan this way, with up to 20 runs.
- `autoStart` and `autoStartWhen` — the phase's runs start without a person's approval, for every card or only for cards matching the rule. To start only cards a trusted person vouches for, add `item.trusted equals true` to `autoStartWhen` (the author, or for a GitHub pull request filed by a review request, whoever requested the review, until a pull request sweep restamps the author's trust; a failed permission lookup keeps the last stamp until a later sweep succeeds). Items Factory itself authored always count as trusted. By default, [intake routes](#intake-routes) file GitHub and GitLab cards from outside the write-access circle in Work › Intake, where nothing starts on its own.
- `exitTool` — a tool name, or `{ id, approved, refused, autoApprove, autoApproveWhen }`, that ends the phase. The session working the card there ends the phase by calling it. A call that **names an outcome** (the tool returns `exitOutcome({ outcome, reason, details?, headSha? })`, as `factory_self_review` does) reports that outcome when the phase declares it, and nothing when it doesn't; an outcome into the phase itself keeps the card there. Otherwise a call is **approved** (the tool succeeded; for `submit_plan`, the plan was approved), **refused** (a person declined it, or the tool returned `exitRefused`, such as a rejected plan) or **failed** (the tool threw or returned an error: that reports nothing, and the agent may call it again). `approved` names the outcome an approved call reports; without it, an approved call only lifts the hold and the session reports the outcome with `factory_report_outcome`, which refuses until the call was approved. `refused` names the outcome a refused call reports; without it a refused call keeps the card in the phase and the agent revises and calls again. Factory records the result like a reported outcome (with its commit, count and details) and moves the card when the run ends, unless a board tool rule for the exit tool moves it first; until then an agent's move on to another working phase, and a board rule's move to the phase `approved` names, is rejected with `approval_required`. `factory_report_outcome` refuses the outcomes the exit tool maps, naming the tool; the phase's other outcomes are reported with it as usual. A run that ends before the exit tool ended the phase (it was never called, or only refused or failed, or approved with no outcome reported after) gets one more run whose prompt names it; after that the card needs attention. A person can move the card at any time. The phase needs at least one next phase. `autoApprove` and `autoApproveWhen` only decide whether the tool approves itself, for every card or only cards matching the rule, or waits for a person; they are the only way plans are approved without a person. Factory sessions already run tools without asking, so for `submit_plan` this means an auto-approved plan is accepted without a person. Any other exit tool that pauses for a yes or no is approved the same way, and the sessions following the card are told a run waits on them only when a person has to answer. Work's Planning declares `{ id: 'submit_plan', autoApprove: false, approved: 'advance' }`: every plan waits for a person, who approves `submit_plan` in a signed-in chat (or moves the card), and its approval reports `advance`, so Factory moves the card to Building when the run ends.
- `outcomes` — `[{ key, label, to }]`, how the phase's work can end. The session working the card never moves it: it reports one outcome with `factory_report_outcome({ outcome, reason })`, and Factory moves the card to that outcome's `to` through the board engine once the session's run ends. A person, a provider event or a board rule can still move the card at any time. Each `to` must be the phase itself (the card stays) or one of its `nextPhases`, and keys are unique; a board that breaks either fails to compile. Unset, the phase offers one outcome per next phase, keyed and labeled by that phase. The factory-phase signal lists them, and the outcome the session reported. Work's Planning lists `advance` (Plan approved, to Building), `rest`, `done` and `cancel`; Building lists `review` (Change request opened, to Review), `replan`, `done` and `cancel`. Factory records every reported outcome on the card with the commit it was reported at (the full `headSha` the session passes, which a review of a change request must pass; any other phase falls back to the card's last synced head), the optional Markdown `details` the next phase's session reads, and a count per phase and outcome that a person moving the card resets. An outcome reported from a `review`-context phase on a pull request's own card never moves it: the card follows its pull request. A move the board refuses (other than a card that changed under it) fails the run's decision for a person to pick up.
- `tools` — tool ids the phase grants: any session tool, built-in (`source_control_*`, `factory_*` and `restart_sandbox`), custom from the Factory `tools` option, or from Mastra Connect. Once any phase of a board grants a tool, a session may call it only for a card in a phase that grants it, from the session working that phase, and Factory refuses the call elsewhere, naming the phases that do. A tool no phase of a board grants stays open to every phase, so granting one to a single phase takes it from all the others. Each id is unique and uses letters, digits, `_` and `-`; a board may list an id no session gets right now, since custom and Connect tools resolve per run, and it grants nothing until one does. For `source_control_create_change_request`, a card that already has a change request, a pull request's own card and a change request on another repository are not restricted. A phase's exit tool is never restricted by grants, and a board can't grant `factory_transition_work_item`, `factory_report_outcome` or `factory_self_review`: they move cards, so every phase keeps them. `GET /web/factory/tools` lists the tools sessions get, grouped `source_control`, `factory`, `integration` (with the integration's id and name), `custom` or `connect`, each as sessions get it (a name an earlier source took isn't listed again); the phase editor's **Tools** section (each tool switched on where the phase may call it; turning one off grants it to the other working phases, and one every working phase may call is granted nowhere, apart from `source_control_create_change_request`, which they all grant, since Factory finds a board's self-review by that grant, and is never changed in a way that moves the board's self-review or pull request review to another phase; the phase's exit tool and a tool only that phase may call stay on) and **Settings → Tools → Session tools** read it, showing Mastra Connect tools only under the project's active connections. Grants cover the tools Factory adds to sessions, which the catalog lists; a session's own file, shell, plan, task and MCP tools aren't checked. A tool id is at most 64 characters.

Rules test a card's facts, read from its work item as the provider reported it:

| Fact                  | What it is                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `item.labels`         | The item's labels.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `item.title`          | The card's title.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `item.author`         | Who opened the item.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `item.key`            | The provider's key: `acme/app#42` (GitHub), `acme/app!7` (GitLab merge request), `ENG-12` (Linear), `OPS-3` (Jira), `INC-7` (incident.io).                                                                                                                                                                                                                                                                                          |
| `item.state`          | The provider's state: `open`, `closed` or `merged` on GitHub and GitLab, the workflow state name (`In Progress`) on Linear and Jira.                                                                                                                                                                                                                                                                                                |
| `item.assignees`      | Who the item is assigned to, as a list.                                                                                                                                                                                                                                                                                                                                                                                             |
| `item.pullRequest`    | The number of the card's open pull or merge request, absent when it has none.                                                                                                                                                                                                                                                                                                                                                       |
| `item.trusted`        | Whether the item's author has write access or is Factory itself (see below); for a GitHub pull request filed by a review request, whether the person who requested the review does, until the pull request sweep restamps its author's. Rules saved with the old name `author.trusted` read as `item.trusted`.                                                                                                                      |
| `pullRequest.trusted` | On a pull request event, whether that pull request's author has write access (or Factory opened it); otherwise, whether the author of the card's working pull request does. Absent when there is neither.                                                                                                                                                                                                                           |
| `source.kind`         | `issue`, `pull_request`, …                                                                                                                                                                                                                                                                                                                                                                                                          |
| `source.integration`  | The integration that filed it: `github`, `gitlab`, `linear`, `jira`, `incidentio`, …                                                                                                                                                                                                                                                                                                                                                |
| `source.provider`     | The provider the work item comes from; the integration for every integration Factory ships.                                                                                                                                                                                                                                                                                                                                         |
| `source.repository`   | Where the item lives, compared case-insensitively. GitHub: `owner/repo` (`mastra-ai/mastra`, never the bare `mastra`). GitLab: the full project path, subgroups included (`acme/platform/api`). Linear: the team key (`ENG`). Jira: the project key (`PLAT`). Absent for incident.io items (test `source.provider equals incidentio` instead) and for manual cards, which have no `source.*` facts (test `source.kind not_exists`). |

Strings compare case-insensitively, so `source.repository equals Acme/App` matches `acme/app`. A list fact (`item.labels`, `item.assignees`) is tested by its members: `item.assignees equals ada` matches when Ada is one of the assignees, and an empty list counts as missing, so `item.assignees exists` matches only assigned items. A fact the item doesn't have fails every operator except `not_exists`, `not_equals`, `not_contains` and `not_in`.

The example below is a custom board, not Work's behavior: it auto-starts and auto-approves planning only for cards labelled `effort:low`.

```typescript
const LOW_EFFORT = {
  operator: 'AND',
  conditions: [{ field: 'item.labels', operator: 'contains', value: 'effort:low' }],
} as const;

const releaseBoard = defineBoard({
  id: 'release',
  name: 'Release',
  initialPhase: 'backlog',
  phases: {
    backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['plan'] },
    plan: {
      name: 'Plan',
      kind: 'working',
      runner: { context: 'build', skill: 'factory-plan' },
      autoStart: true,
      autoStartWhen: LOW_EFFORT,
      // An approved plan reports `build`, the move Plan's outcome into Build.
      exitTool: { id: 'submit_plan', approved: 'build', autoApprove: true, autoApproveWhen: LOW_EFFORT },
      nextPhases: ['build', 'canceled'],
    },
    build: { name: 'Build', kind: 'working', runner: { context: 'build' }, nextPhases: ['done'] },
    done: { name: 'Done', kind: 'terminal' },
    canceled: { name: 'Canceled', kind: 'terminal' },
  },
});
```

**Migration:** `defineBoard()` still accepts the old field names and maps them to the new ones straight away: `title` → `name`, `role` → `runner.context`, `next` → `nextPhases`. It logs one warning per board that still uses them. Setting both `title` and `name`, or `role` and `runner.context`, to different values is rejected. `outcomes`, `onEnter` and `onExit` are ignored (see [Board lifecycle rules](#board-lifecycle-rules)); outcome targets are added to `nextPhases`. The board `defineBoard()` returns still has the old names as read-only copies — `board.title` and `phase.title` equal `name`, a working phase's `role` equals `runner.context`, and `phase.next` is set when the phase declared `next` — so code that reads them, or passes a defined board's phases to `defineBoard()` again, keeps working. They are deprecated; read `name`, `runner.context` and `nextPhases` instead. The board catalog (`GET /web/factory/projects/:id/boards`) still sends `title` and `role` beside the new fields for older clients. Card session keys do not change: a phase's context is its old role.

### Runs that outlive their process

Every Factory session and phase run executes on the evented workflow engine, whatever `MASTRACODE_EXPERIMENTAL_AGENT` or the `experimentalAgent` setting say. Each agent step is a message on the `pubsub`. When the process running a step stops (a crash, a deploy, an out-of-memory kill), the run continues only if the pubsub hands that unacknowledged message to another consumer: a pubsub whose `redeliversUnacked` is `true`, such as `RedisStreamsPubSub` from `@mastra/redis-streams`. That holds at any process count, one included, because the restarted process picks the message up again.

On any other pubsub, including the in-process default, a run whose process stops fails instead, and Factory logs a warning at startup saying so. The in-process default also delivers only within one process, so a Factory on it must run as a single process; the warning says that too. Factory sets no `recovery` option on the Mastra instance: the broker's redelivery is what continues a run.

```typescript
import { RedisStreamsPubSub } from '@mastra/redis-streams';

new MastraFactory({ storage, pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL }) });
```

Factory releases before this one ran the coding agent on the plain engine. A run of it that was waiting for a tool approval when you upgrade can't be resumed by the evented agent, so at boot Factory ends each such run and wakes its session with a message to continue. The agent makes the tool call again, and it waits for approval on the evented engine. When several processes boot at once, one of them ends and continues each run.

### Run cap and the run queue

Each server process runs at most 10 automated runs at once. A run is a skill or prompt started on a card (`invokeSkill`), a message sent to a card's session (`sendMessage`), or pull request activity delivered to one (`signalActivity`). Runs past the cap wait, oldest first, until a slot frees. Raise or lower the cap with `dispatcher.maxInFlight`, or `MASTRACODE_DISPATCH_MAX_IN_FLIGHT` in the Mastra Code web server:

```ts
const factory = new MastraFactory({ storage, dispatcher: { maxInFlight: 25 } });
```

The cap counts per process, not per deployment: three replicas with the default run up to 30 at once.

A reply a person writes on a card's GitHub pull request or issue doesn't wait behind automated runs. Each process keeps 2 more slots for these replies, claims them ahead of automated runs, and lets them borrow a free automated slot once the reserve is full. Change the reserve with `dispatcher.maxInteractiveInFlight`, or `MASTRACODE_DISPATCH_MAX_INTERACTIVE_IN_FLIGHT`; `0` keeps no reserve, though replies are still claimed first:

```ts
const factory = new MastraFactory({ storage, dispatcher: { maxInFlight: 10, maxInteractiveInFlight: 2 } });
```

A run counts as a reply only when GitHub reports its sender as a user (not a bot), the sender is a trusted collaborator, Factory didn't write it, it would wake the session, and no rule passed it along from another event. Everything else, including GitLab, Linear, Jira and incident.io activity, waits as an automated run.

The caps bound how many slots the dispatcher holds, not how many agents run. With the defaults a process holds up to 12 slots. Pull request activity (`signalActivity`) frees its slot once the session accepts it, so the run it wakes continues outside the cap. Messages you send from the Factory UI or Slack, and approval notices to a following session, go to the session directly and never wait for a slot.

The board shows how many runs are going and how many are waiting, and opens a list of them: the runs going, then the waiting ones oldest first. A waiting card reads `Queued (#3)`. Manual starts take the same slots and are claimed ahead of these runs, but are not listed. `GET /web/factory/projects/:id/run-queue` returns the same data. Factory reads the counts from storage, and runs a host started from their cards' board runs.

- `slots` — this server's automated `inUse` and `cap`, with the reply reserve's `interactive.inUse` and `interactive.cap`, or `null` when the host doesn't report them. A reply that borrowed an automated slot counts in `inUse`. Other replicas keep their own. A host that runs each phase's agent on its own runtime (`executePhaseKickoff`), such as Mastra Platform, reports none: its slot frees as soon as the run starts, so slots don't bound its runs.
- `running` and `claimed` — the project's runs going, on any replica: runs a server holds a slot for, and runs a host started (`executePhaseKickoff`) while their card's board run is `running` or `probing` on that kickoff, as `BoardLiveStateRoutes` reads it from its `boardEngine` (`boardRuns`). A host's run paused for approval, ended, waiting to run again after a failure, or whose card's binding is revoked (the card moved on) doesn't count; without an engine that keeps board runs, none does. `claimed` lists up to 50 of them, oldest first. A manual start holding a slot counts in `slots.inUse` but not here, so `running` can be lower than `inUse`.
- `queuedCount` and `queued` — every run waiting for a slot, and up to 50 of them: waiting replies first, then runs a host will start, then automated runs, each oldest first, with their `lane` (`interactive` for a person's reply, else `automated`), `position` within that lane, card, phase and the skill they will run. `queuedByLane` splits `queuedCount` by lane. A retry still backing off is not waiting yet.
- Each entry has an `id` and a `source`: `decision` for a rule decision, with its `decisionId`, or `kickoff` for a run a host starts itself, whose `decisionId` is `null`.

Reading the queue never settles a kickoff.

### Unloading idle sessions

A loaded session holds its conversation, tool results, workspace and process output in server memory. Factory unloads a session from the process when it no longer needs it, so memory follows the sessions in use rather than every session the process has ever opened:

- **Released.** When Factory stops a session's sandbox (a card leaves the context, or finishes) the session is unloaded too.
- **Idle.** A session with no activity for 30 minutes is unloaded. Each process checks its own sessions once a minute.

A session stays loaded while a run is in flight, while it waits on an approval or an `ask_user` / `submit_plan` answer, and while a browser tab follows its stream. An idle session also stays loaded while its sandbox runs a background process the agent started, such as a dev server, because the agent can only read or stop that process through the loaded session. A released session that is busy is unloaded once its work ends.

Unloading keeps the thread, its messages, the session row and the sandbox. Unloading does not stop the sandbox; a released session's sandbox was already stopped by the release. The next message, run, wake or opened tab loads the session again on its thread and reattaches to the sandbox. Without `auth`, a deferred wake for an unloaded session waits until something else loads it, as it does after a restart. What lives only in memory is lost: session state not stored on the thread, auto-approvals granted in the session, and events from before the reload.

Change the timeout and check interval with `idleSessionUnload`. `idleMs: 0` turns off the idle check but still unloads released sessions, and `false` keeps every session loaded until it is deleted:

```ts
const factory = new MastraFactory({ storage, idleSessionUnload: { idleMs: 60 * 60_000, sweepIntervalMs: 5 * 60_000 } });
```

### Recall embedder

With a `vector` store, agent memory embeds thread text for recall search. By default it embeds locally with fastembed (bge-small, 384 dimensions) in a worker process on the Factory host, so it shares the host's CPU with the server. Set `embedder` to embed with a hosted model instead:

```ts
const factory = new MastraFactory({
  storage,
  vector,
  // Reads OPENAI_API_KEY
  embedder: 'openai/text-embedding-3-small',
});
```

`embedder` takes any `provider/model` embedding id the model router knows, such as `openai/text-embedding-3-small` or `google/gemini-embedding-001`, which reads that provider's key from the server environment. A Mastra gateway id such as `mastra/openai/text-embedding-3-small` reads `MASTRA_GATEWAY_API_KEY`. Any AI SDK embedding model also works. To pass a key directly, use `new ModelRouterEmbeddingModel({ id, apiKey })` from `@mastra/core/llm`. `embedderOptions` is passed to every embedding call.

- **One model per deployment.** Every agent's memory in the deployment uses this embedder, because all tenants share one vector index.
- **Whose key it is.** The embedder runs on the operator's key, outside tenant credential resolution. Accounts never use the server's provider keys, but a server `MASTRA_GATEWAY_API_KEY` also lets every account without its own gateway key run `mastra/` chat models on your credits. Use a provider id to keep the embedding key out of chat.
- **Checked at startup.** `new MastraFactory()` throws when `embedder` is set without `vector`, or when a router string's provider key is missing.
- **Thread text leaves the host.** A hosted embedder sends thread text to that provider. Tenants that need a different provider need their own deployment and vector store.
- **Switching models.** Vector indexes are named by dimension, so a model with a different dimension starts an empty index, and recall doesn't find content observed before the switch. Earlier content isn't re-embedded. Don't switch between two models with the same dimension on one vector store, including from the default fastembed to a 384-dimension model: their vectors would share an index, can't be compared, and recall would return wrong results without an error.

### The `factory-work-item` signal

Every session bound to a card gets a `<factory-work-item>` state signal describing it, re-rendered only when the card, its sources or the binding change. It carries the card's key, title, URL, board and phase, next phases, labels, author and whether they're trusted, and the session's branch; its sources (issue and each pull or merge request, with state, head commit, a head branch that passes Factory's branch-name check, and the tool to fetch details); and Factory's state: whether the plan was approved, self-review rounds used, the last self-review and PR review verdicts with the commits they covered and findings, and the card's open change request. The session that reviews a pull request also gets the procedure to follow, the checkout steps and the pull request head to review. The source description is included, inside an `<untrusted-source-description>` block when an outside author wrote it. Comment threads are not included.

### Agents on a phase

A working phase's `runner.agentId` names the agent that works its cards. It defaults to `code-agent`, the only agent Factory runs.

Naming another agent is for a host that serves boards from Factory storage and runs the cards with its own runner, without `MastraFactory`. For that host, Factory stores the agent and shows it:

- The agent is stored on the phase and on the run queued when a card enters it: the `invokeSkill` decision carries `agentId`. Such a phase needs no `skill`. Without one the run is a plain prompt, the card's URL or title then the runner's `instructions`, and it keeps the phase's `goal`.
- The board catalog lists the agents a phase of the project may name in `agents`, `code-agent` first, and gives each working phase its `agentId`. The Factory UI names the agent on the phase's card.
- The host lists each project's agents through the `projectAgents` option of the `ProjectBoardCache` its board routes read. A board that names an agent its project does not have is refused when it is stored (`422 unknown_agent`). When a project loses an agent later, its boards still load, with the problem in the catalog's `problems`.

```typescript
import { ProjectBoardCache } from '@mastra/factory/boards/project-boards';

const boards = new ProjectBoardCache({
  ...options,
  projectAgents: {
    // Read again each time the project's boards are rechecked.
    list: async ({ orgId, factoryProjectId }) => [{ id: 'support-agent', name: 'Support' }],
  },
});
```

Factory never runs that phase, and it has no API yet for a host to take over its runs. In a `MastraFactory`:

- `new MastraFactory()` throws for a code board that names another agent, and the error names the phase and the agent.
- Storing such a board, through the boards API or `upsertBoard()`, is refused with `422 unknown_agent`.
- A queued run for another agent can only come from a board another host stored. It fails with `unsupported_agent`, shown on the card as "Factory does not run this phase's agent", and never starts on `code-agent`, whether or not a person approves the phase.

An agent id is 1–64 letters, digits, hyphens and underscores, starting with a letter or digit. `code-agent` in another case, such as `Code-Agent`, is refused.

### The model a phase runs on

A working phase's `runner.model` sets what the code agent runs it on, the same choice a person makes in a session: `{ kind: 'pack', packId }` or `{ kind: 'model', modelId, thinkingLevel }`. Factory reads it each time a run resolves its model, so a card that moves on switches model, even within one session. A model a person picked in the session wins over it, and a phase without one runs on the default pack, as does a phase whose pack was deleted. Another agent working the phase runs on its own models.

Phases name models only where the project's runs share one pack set (`factory` or `hybrid` model scope). A host serving boards from Factory storage passes those packs with `ProjectBoardCache`'s `projectModelPacks` option, `projectModelPacksOf(projectsStorage)`. Without it, the catalog lists no `modelPacks` and a board naming one is refused with `422 unknown_model_pack`.

### Skills for custom boards

A phase's `runner.skill` runs a skill when a card enters the phase. Use a built-in skill such as `factory-plan`, or write your own. Factory finds a skill in this order; the first match wins:

1. **Code skills** — passed to `new MastraFactory({ skills })`, created with `createSkill()` from `@mastra/core/skills`.
2. **Folder skills** — `src/mastra/factory-skills/<name>/SKILL.md` in your app. `mastra build` copies the folder into the build output. The older `src/mastra/public/factory-skills` still works; when both exist, `src/mastra/factory-skills` wins. Factory also looks in `public/factory-skills`, `factory-skills` and `output/factory-skills` under the working directory, and uses the first that exists. Supporting files, such as `references/`, can sit next to `SKILL.md`.
3. **Built-in skills** shipped with `@mastra/factory`.
4. **Factory skills** — skills an organization admin created for one Factory in Settings › Skills (see [Create skills for one Factory](#create-skills-for-one-factory)). They only fill names the first three don't use.

A skill with the same name as a built-in skill replaces it, for the built-in boards too. A code skill replaces the whole folder skill of the same name, including its supporting files. Repository skills in a project's own repository never replace these.

Skill names use 1–64 lowercase letters, digits and single hyphens, such as `release-notes`. A folder skill's `name` must match its directory name. Names in `skills` must be unique, or the constructor throws.

```typescript
import { createSkill } from '@mastra/core/skills';
import { MastraFactory } from '@mastra/factory';
import { defineBoard } from '@mastra/factory/boards';

const releaseNotes = createSkill({
  name: 'release-notes',
  description: 'Draft release notes for a work item',
  instructions: 'Group the release notes by package and end with a one-line summary. Then move the card to Published.',
});

const notesBoard = defineBoard({
  id: 'notes',
  name: 'Notes',
  initialPhase: 'backlog',
  phases: {
    backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['drafting'] },
    drafting: {
      name: 'Drafting',
      kind: 'working',
      runner: { context: 'writer', skill: 'release-notes' },
      nextPhases: ['published'],
    },
    published: { name: 'Published', kind: 'terminal' },
  },
});

const factory = new MastraFactory({ ...config, boards: [notesBoard], skills: [releaseNotes] });
```

The same skill as a folder skill is `src/mastra/factory-skills/release-notes/SKILL.md`:

```markdown
---
name: release-notes
description: Draft release notes for a work item
---

Group the release notes by package and end with a one-line summary. Then move the card to Published.
```

The skill receives the card's link, or its title when it has none, as arguments. Every Factory session can also load your skills on request, like the built-in ones.

When a card enters the phase and the skill does not exist, no run starts and the card stays in the phase. The start fails with `Skill not found: <name>.`; after a few quick retries it stays failed, and you can retry it once the skill exists. The constructor logs a warning for each phase that names a missing skill. It also warns when a phase outside the `review` context runs a review skill (`factory-review`, `factory-rereview`, `factory-self-review`, `factory-gitlab-review`, `factory-gitlab-rereview`), because sessions only load those for reviews.

Settings › Skills shows the skill each custom phase runs, marks a phase whose skill is missing, marks built-in skills your app replaces, and lists your other skills under **App skills**.

### Edit skills for one Factory

Organization admins can change the instructions of any skill for one Factory, without redeploying. Open Settings › Skills, choose **Edit** on a skill, change its description or instructions, and save. This works for built-in, folder and code skills, including the review skills. Other members can open a skill but not change it.

An edit applies to that Factory only and takes precedence over the code, folder and built-in versions of the skill. Sessions that start after the save use it; running sessions keep the version they started with. A skill name cannot change, and the saved `SKILL.md` must pass the same checks Factory uses when it loads skills, or the save is rejected. Review skills stay limited to review sessions when edited.

An edited skill shows an **Edited** badge. When the original changes after the edit, for example in a new release of `@mastra/factory` or of your app, the editor says so; the edit stays in place until you choose **Revert to original**. If the original skill is removed from your app, its edit stops applying.

Saves and reverts are recorded in the audit log as `factory.skill.updated` and `factory.skill.reverted`. The API is `PUT` and `DELETE` on `/web/factory/projects/:id/skills/:name`, and `GET /web/factory/skills?projectId=<id>` lists a Factory's skills with its edits.

### Create skills for one Factory

Organization admins can also add a skill to one Factory without changing the app. Open Settings › Skills, choose **New skill**, enter a name, a description and instructions, and choose **Create**. The name uses 1–64 lowercase letters, digits and single hyphens, such as `release-notes`, and can't be one an app or built-in skill already uses; edit that skill instead.

A created skill belongs to that Factory only and shows a **Custom** badge. Its sessions can load it from their next start, like any other skill, and a phase of its boards can run it as `runner.skill`. `factory.upsertBoard()` accepts a board that runs a created skill only when `projects` lists the projects, and each of them must have created it; a board for `'all'` projects may only run the app's skills. Choose **Edit** to change it, and **Delete** to remove it; a phase that runs a deleted skill shows it as missing, and cards entering that phase fail to start until you pick another skill. A repository skill with the same name is hidden in that Factory's sessions, as it is for app skills.

If your app later ships a skill under the same name, the app's skill takes over the name and the Factory's text becomes an edit of it: it keeps applying, the editor notes that the original changed, and **Revert to original** switches to the app's skill.

Creating and deleting are recorded in the audit log as `factory.skill.created` and `factory.skill.deleted`; changes to a created skill as `factory.skill.updated`. The API is `POST /web/factory/projects/:id/skills` with `{ "name", "content" }`, where `content` is the full `SKILL.md` whose frontmatter `name` matches; `PUT` and `DELETE` on `/web/factory/projects/:id/skills/:name` update and delete it. `GET /web/factory/skills?projectId=<id>` lists created skills with `origin: "project"`. From the CLI:

```bash
mastra api factory skill create <project-id> '{"name":"release-notes","content":"---\nname: release-notes\ndescription: Write release notes for a merged change\n---\n\n# Release notes\n"}'
```

### Execute a custom board

Custom boards can create linked items, start working roles, transition through bound tools, and react to completed tool results. Board and phase identifiers contain 1–128 letters, digits, underscores, or hyphens and start with a letter or digit. Identifiers are case-sensitive and cannot contain surrounding whitespace.

This configuration runs a release rehearsal through `backlog → preparing → build → done`. Add it to an existing Factory host with configured storage, a GitHub integration, a connected project repository, a sandbox, and organization-scoped model credentials. Enable automatic runs for the project. The repository must contain a `release:check` package script; it should validate the release without publishing it.

```typescript
import { MastraFactory } from '@mastra/factory';
import type { MastraFactoryConfig } from '@mastra/factory';
import { defineBoard } from '@mastra/factory/boards';
import type { BoardPhaseDefinition } from '@mastra/factory/boards';
import { createSkill } from '@mastra/core/skills';

const prepareRelease = createSkill({
  name: 'prepare-release',
  description: 'Inspect the release changes',
  instructions:
    'Inspect the release changes. When ready, call factory_report_outcome with outcome build and a short reason.',
});

const checkRelease = createSkill({
  name: 'check-release',
  description: 'Rehearse the release check',
  instructions:
    'Run npm run release:check && printf "RELEASE_CHECK_PASSED\\n" with execute_command. This is a rehearsal; do not publish anything.',
});

type ReleasePhase = 'backlog' | 'preparing' | 'build' | 'done';

const releaseBoard = defineBoard<'release', Record<ReleasePhase, BoardPhaseDefinition<ReleasePhase>>>({
  id: 'release',
  name: 'Release',
  initialPhase: 'backlog',
  phases: {
    backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['preparing'] },
    preparing: {
      name: 'Preparing',
      kind: 'working',
      runner: { context: 'release-preparer', skill: 'prepare-release' },
      nextPhases: ['build'],
    },
    build: {
      name: 'Build',
      kind: 'working',
      runner: { context: 'release-publisher', skill: 'check-release' },
      nextPhases: ['done'],
    },
    done: { name: 'Done', kind: 'terminal' },
  },
  tools: {
    execute_command: {
      onResult: context => {
        if (
          context.item.stages[0] !== 'build' ||
          context.result.status !== 'success' ||
          typeof context.result.value !== 'string' ||
          !context.result.value.trimEnd().endsWith('RELEASE_CHECK_PASSED')
        ) {
          return;
        }
        return {
          type: 'transition',
          idempotencyKey: `${context.ingress.id}:checked`,
          board: 'release',
          stage: 'done',
        };
      },
    },
  },
});

export function createFactory(config: Omit<MastraFactoryConfig, 'boards'>) {
  return new MastraFactory({
    ...config,
    boards: [releaseBoard],
    skills: [prepareRelease, checkRelease],
  });
}
```

Use the host's normal `prepare()`, `new Mastra(...)`, and `finalize()` sequence. Working roles name bindings on the shared Code Agent; they do not register separate agents. Factory has no per-role agent configuration option. Each phase's skill supplies the role-specific instructions.

Create a card with `POST /web/factory/projects/:id/work-items`, passing `board: 'release'`, a title, and the GitHub issue's `externalSource`. The card starts in `backlog`. Then use `POST /web/factory/projects/:id/work-items/:workItemId/transition` with `board: 'release'`, `stage: 'preparing'`, the returned `expectedRevision`, a unique `requestId`, and a `cause`. Send these requests as an authorized user using the host's authentication. The move starts the preparer. Its bound tool advances to `build`; the publisher's completed check produces a deferred transition to `done`. Terminal entry revokes the binding and releases the sandbox. The Factory UI performs the same operations against installed boards (see below); verify the persisted card's board, phase, and deferred decision status either way.

Tool-result and integration handlers may return `upsertLinkedWorkItem` targeting a different installed board. Linked cards enter that board's declared initial phase before moving to the requested phase. Existing cards cannot be reassigned to another board through either decision type. Targets are validated against their own installed board before acceptance and again before uncommitted deferred effects execute; a phase declared only on another board is not valid. Committed replay returns its recorded result, even if the installed configuration has changed since.

Custom phase signals and persisted tool-result ingestion use the item's installed board. Bound tools re-resolve the live binding, retain revision and topology checks, and reject session reassignment. A custom role named `triage` does not inherit Work's classification requirements. Existing authorization, external-author safeguards, and board-owned policies still apply.

### Custom boards in the Factory UI

`GET /web/factory/projects/:id/boards` returns the project's boards (its code boards, then its stored boards) for an authorized user: each board's `id`, `title`, `initialPhase`, declaration-ordered `phases` (with `kind`, and for working phases `role`, the `skill` the runner starts and the `agentId` that runs it), and transition topology. `agents` lists the agents a phase of the project may name, `code-agent` first. Working phases also give their `model`, and `modelPacks` and `defaultModelPackId` list the packs a phase may name (see [The model a phase runs on](#the-model-a-phase-runs-on)). Handlers, policies, and prompts are never serialized. The Factory UI reads this catalog instead of assuming Work:

- Installed boards appear in the sidebar — built-ins first, then custom boards in registry order. Work keeps `/factories/:id/work` (`/factories/:id/review` redirects there, filtered to pull requests); custom boards open at `/factories/:id/boards/:boardId`. An unknown board ID or a failed catalog request shows an explicit unavailable state rather than falling back to Work.
- Columns, phase labels, and working/terminal presentation come from the phase definitions. Card creation sends the selected `board`, so the server picks the initial phase. Card menus offer only moves the topology declares; the server still enforces policy, authorization, and revisions.
- A card's persisted `board` decides which board it belongs to. UI actions cannot move a card to a different board.
- Settings › Skills groups built-in skills under Work. For each custom board it shows the skill each phase runs (`runner.skill`) and the roles of phases that run no skill; those phases' kickoff instructions live in the board definition. Your app's other skills appear under App skills.
- Not yet board-aware: the Overview funnel and stage-hold metrics (Work-only), search scopes (Work sessions), and the automation toggles that are specific to Work triage and review. Custom-board cards still count toward in-flight totals and appear in activity and audit logs.

### One project per Factory

A Factory instance is moving to one project per organization. The Factory UI no longer offers **Create factory**: onboarding creates the organization's first project, and the project switcher only lists the projects that already exist. Creating another project with `POST /web/factory/projects` when the organization already has one is deprecated. It still works, and Factory logs once per process:

```text
[Mastra Factory] Creating more than one Factory project in an organization is deprecated: each organization will have one Factory project. The project is still created; see the README "One project per Factory" section.
```

Existing projects keep working and stay reachable from the switcher. To split work for different teams or repositories inside one project, use boards and [intake routes](#intake-routes).

### Choose which sources feed a project

Intake bindings are explicit, and only organization admins change them or the synced sources; members can read both. A Linear project, Jira project, GitLab project, incident.io source or GitHub repository only feeds a Factory project once it is bound to it. The server files its items as cards; the board and search read only those cards and never ask a provider for its list, so nothing is filed just by opening a board. A binding decides only which project a source feeds. Where its cards land is up to the project's [intake routes](#intake-routes): a new card is filed in the default board's first phase, and the first route that matches it places it. To send one repository, Linear team or Jira project to its own board, add a route with a `source.repository` condition. A route sees where an item lives, not which binding brought it in: two Linear projects in the same team share the team key, so a route can't send them to different boards.

- **Linear:** each project binding feeds one Factory project.
- **Jira:** One Jira project can feed several Factory projects: each binding takes either all issues or only issues carrying its labels (Settings › Intake › Jira routing, or `labels` on `PUT /web/intake/bindings`). Each label belongs to one binding per Jira project, and only one binding per project can take all issues. Label bindings win over the all-issues binding; an issue carrying labels of two label bindings goes to the binding created first. The split happens in the JQL each Factory sends, so every issue is filed in exactly one Factory. Labels only decide placement when an issue is first filed: relabelling an issue, or editing a binding's labels, does not move existing cards. Remove one Factory's binding with `DELETE /web/intake/bindings?integrationId=jira&sourceId=…&factoryProjectId=…`. Both `JiraIntegration` and `PlatformJiraIntegration` run a reconciliation sweep every five minutes by default, with or without an open browser: it reads the 150 most recently updated issues of each routed Jira project (five pages, counted per project so a busy one cannot starve the others) and files a work item for each new one, refreshes the status and metadata of imported cards, and transitions the linked card of a closed issue to done or canceled. Both accept a `rules` option to replace or disable the `issueObserved` / `issueClosed` defaults. Agents on Jira-sourced runs get `jira_get_issue` and `jira_create_comment`. Set `MASTRACODE_JIRA_RECONCILE_INTERVAL_MS` to a positive millisecond interval to change its cadence.
- **GitHub:** pull requests come from every repository linked to the project. Issues come only from repositories in the organization's GitHub list in Settings › Work Intake; linking a repository adds it to that list unless the link request sends `selectIntake: false`, and adding a repository to the list brings in its open issues. To send one repository's issues and pull requests to another board, add an intake route with a `source.repository` condition; for labelled issues, an `item.labels` condition. A label change on an issue updates its card's labels and never moves the card.

Each connected service in Settings › Work Intake lists the sources it brings in, and a service with no source selected brings in nothing: there is no separate on/off switch, and a selection saved while a service was switched off reads as empty. Vanta has a single source, every active vulnerability on the connected account, which syncs only while it is selected. Dependabot alerts keep their own switch.

Label routes (`GET`/`PUT /web/intake/label-routes`) and a binding's `board` were removed: use an intake route with any condition on the work item instead, such as `item.labels contains release` or `source.repository equals acme/app`. The label-route endpoints answer `410` with `label_routes_removed`, and a `board` an older client still sends on `PUT /web/intake/bindings` is ignored. Their stored rows stay, unread.

### Intake workflows

Factory registers `factory-intake` for one observation at a time and `factory-intake-discovery` for finding changes. With an explicit worker allowlist, replace provider intake reconciliation workers with `factory-discovery-<id>` for each enabled integration below. Keep the Connect event poller, Linear migration worker and alert workers where configured. API and worker hosts must enable the same adapters and use the same encryption configuration.

| ID           | Observations and scope                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github`     | Direct and Platform issues and pull requests, linked backlog, tracked changes and missed openings                                                               |
| `gitlab`     | Direct and Platform issue and merge request hooks, linked backlog, listings and tracked repairs. Notes stay on the existing handler.                            |
| `linear`     | Selected team and project listings, tracked refreshes and Platform Connect updates to verified cards. The issue UUID ties observations together across sources. |
| `jira`       | Direct and Platform issue listings and tracked refreshes. The current binding and label precedence determine eligibility.                                       |
| `incidentio` | Direct and Platform follow-up listings and tracked refreshes. Discovery doesn't import incidents.                                                               |
| `vanta`      | Platform active vulnerabilities, every 15 minutes by default. An incomplete snapshot can't resolve a vulnerability.                                             |

When migrating an intake adapter, separate provider reads from decisions. Discovery emits scoped observations through `IntakeDeliveries.accept` instead of calling rule ingest or mutating cards. Await acceptance before acknowledging a delivery or advancing the cursor. Register the provider evaluator and discovery source in Factory preparation, not a second polling worker. The evaluator rechecks the target and invokes existing rules. A snapshot has no webhook actor. Vanta has no comparable revision, so the evaluator reads the current complete snapshot before deciding whether a tracked item is resolved.

#### GitHub delivery

Direct and Platform GitHub issue and pull request delivery now acknowledges durable acceptance, not rule completion. Run the `factory-intake` worker against the same Factory and workflow storage as the API. Include both `factory-intake` and `orchestration` in `MASTRA_WORKERS` on worker-only hosts. The latter enables recovery of interrupted runs. Run `factory-discovery-github` for queued imports and drift checks. Include `scheduler` for cron-aligned checks; the discovery worker uses a timer when the scheduler or schedule storage is unavailable or the configured interval cannot be represented by cron. Keep `platform-github-events` for Platform polling. Links and newly selected sources commit an import request in the same transaction. Periodic discovery checks tracked items and missed openings, not historical backlog.

Issue webhooks carry an observed change; listings supply state without a trusted actor. The adapter resolves linked projects again before applying existing rules. A decision marked `committed` can still be waiting for dispatch.

Each organization gets an observation of up to 128 links and 256 KiB. Failed acceptance must be retried. Completed observations discard their payload immediately; duplicate receipts expire after seven days. Queued events inherit the previous revision even if the receipt expires. Without a previous revision, the worker checks GitHub before applying the observation. Factory requires guarded workflow deletion for this integration (LibSQL or PostgreSQL) and keeps the latest 288 terminal runs. Only a trusted local Studio can inspect run outcomes. Manual starts are disabled.

### Intake routes

Each project has an ordered list of intake routes: the only thing that decides where a new card lands. Admins manage them in Settings › Work Intake › Intake routes or through the API, and anyone in the project can read them. A route names the board events it handles in `on`. Events come in two families: `work_item.*` events are about issues, and every pull or merge request event is `pull_request.*`. A route on `work_item.opened` decides where a new issue lands, and a route on `pull_request.opened` where a new pull request with no card lands: the first enabled route whose `when` matches names its board and phase. `pull_request.opened` is also a card move: when a pull request opens for an issue's unfinished card, the card's board's `pull_request.opened` routes decide where that card moves. A route on `work_item.closed`, `work_item.reopened` or `work_item.updated` decides where an existing issue's card moves when the issue closes, reopens or has its labels or assignees changed; the `pull_request.*` routes do the same for a pull request's card (see [Status events](#status-events-move-existing-cards) and [Label and assignee changes](#label-and-assignee-changes-move-existing-cards)). `work_item.created` is the older arrival event: it files new issues and new pull requests with no card alike, and never moves a card. Routes that name it, or name no event (the default for a route created without `on`), keep that meaning, and the API keeps it as written, so editing an older route never narrows it to issues. A `pull_request.opened` route stored by Factory 0.28 or earlier only ever moved cards, and still does: it files no pull request, so it can't take an outside author's pull request ahead of the outside-authors route. The API returns it with `pullRequestOpenedMovesOnly: true` and Settings lists it with its board's card moves. Every edit keeps it that way, `on` included; to file pull requests, add a route.

**The default routes.** Every project starts with thirteen routes: four for new cards, the last two of which take every other pull request and issue; three that move cards when their issue closes or reopens; and six that move cards when a pull request's status changes or a pull request links to their issue. Issue routes are on `work_item.opened` and pull request routes on `pull_request.opened`. A project set up before routes named the two families keeps its routes as they were: its routes on `work_item.created` file issues and pull requests alike, and it isn't given `Pull requests from outside authors wait in Intake`, which its outside-authors route already covers. The first, `Outside authors wait in Intake`:

```json
{
  "on": ["work_item.opened"],
  "when": {
    "operator": "AND",
    "conditions": [
      { "field": "source.integration", "operator": "in", "value": ["github", "gitlab"] },
      { "field": "item.trusted", "operator": "equals", "value": false }
    ]
  },
  "target": { "boardKey": "work", "phaseKey": "intake" }
}
```

It files GitHub and GitLab issues from authors outside the write-access circle in Work › Intake, and the second, `Pull requests from outside authors wait in Intake` (on `pull_request.opened`, with `source.kind equals pull_request` too, so as a card move it never sends an issue's card back), does the same for their pull requests, ahead of the routes after it. Intake is a resting phase, so nothing starts there on its own. Any session, a person's or an agent's, can move the card on, and that move starts the next phase's run. Pushes to a pull request resting in Intake don't re-review it, and comments and edits on an issue never re-run Triage (see GitHub event rules). Trusted authors' cards, and Linear, Jira and incident.io cards (which carry no trust stamp), land where they did before. The third, `Pull requests go to Review`, has no condition and sends every other new pull request and merge request to Work › Review, where the reviewer runs once a person starts it, or on its own when the phase has `autoStart`. Because it comes after the outside-authors route, an outside author's pull request still waits in Intake. A pull request Factory opened for one of its own cards is filed by that card's rule, which no route re-places: it is attached to the authoring card, which goes out for review. Pull requests opened before attaching existed keep their own card.

The other three move Work cards when their issue's status changes:

| Route                                         | `on`                     | `when`                          | Target          |
| --------------------------------------------- | ------------------------ | ------------------------------- | --------------- |
| `Closed issues go to Done`                    | `["work_item.closed"]`   | `event.reason equals completed` | Work › Done     |
| `Issues closed as not planned go to Canceled` | `["work_item.closed"]`   | `event.reason equals canceled`  | Work › Canceled |
| `Reopened issues go back to Intake`           | `["work_item.reopened"]` | none                            | Work › Intake   |

Six more move Work cards on pull request events. The first five agree with the move Work's default pull request rule already makes, so out of the box nothing changes; retarget one to send those cards elsewhere:

| Route                                                         | `on`                                | `when`                                | Target          |
| ------------------------------------------------------------- | ----------------------------------- | ------------------------------------- | --------------- |
| `Merged pull requests go to Done`                             | `["pull_request.merged"]`           | none                                  | Work › Done     |
| `Pull requests closed unmerged go to Canceled`                | `["pull_request.closed"]`           | `source.kind equals pull_request`     | Work › Canceled |
| `Issues whose pull request closed unmerged go back to Intake` | `["pull_request.closed"]`           | `source.kind not_equals pull_request` | Work › Intake   |
| `Pushes to a reviewed pull request re-review it`              | `["pull_request.synchronized"]`     | none                                  | Work › Review   |
| `Requested reviews go to Review`                              | `["pull_request.review_requested"]` | none                                  | Work › Review   |
| `Trusted pull requests take a waiting issue to Review`        | `["pull_request.opened"]`           | see below                             | Work › Review   |

The last one handles a pull request that just linked to its issue's card (see [One card for an issue and its pull requests](#one-card-for-an-issue-and-its-pull-requests)). Its `when` requires `pullRequest.trusted`, `pullRequest.closesIssue`, `closedIssue.phase in ["intake"]` and `closedIssue.hasPullRequest equals false`. Edit `closedIssue.phase` to move cards further along too, or delete it to leave linked cards where they are.

They replace the close handlers each integration used to apply on its own, so a closed GitHub, GitLab, Linear, Jira or incident.io issue lands where it did before, but you can now edit or disable that move. To stop closes from moving Work cards, disable or delete both close routes: a card no route takes stays where it is.

The default routes are stored routes like any other: list them, edit them, disable them, reorder them or delete them through the API. Factory adds each one once, the first time the project's routes are read or written, appending it after the project's existing routes, and doesn't add it back after an admin deletes it. Deleting a default is permanent: recreate it by hand to get it back. A project set up before the pull request or close and reopen routes existed gets them this way too. Routes that joined a pull request to its issue's card (such as the old default `Pull requests that close a waiting issue join its card`) are switched off once and lose the join, so they read as the pull request rule they otherwise are; they are kept so their history stays readable. Pull requests now link on their own. A switched-off join route an admin had changed from that default also gets a `rule_retired` entry in the project's intake decision log naming it, since the new rule may not do all it did: add a card-move rule on `pull_request.opened` to move cards the way it did.

**Everything else.** The last default route, `Everything else goes to Work › Intake`, has no condition and sends every new card the routes before it don't take to Work › Intake. Point it at another board to send there every new card the routes above it don't take, or use **Send new cards to** in Settings, which also copies the close, reopen and pull request routes onto that board: a status event only moves a card through routes on the card's own board. Routes above it still apply, so with the defaults, outside authors' items still wait in Work › Intake and pull requests still go to Work › Review; disable or edit those routes to send them elsewhere too. A new route that places new cards goes just ahead of the first enabled route with no condition that takes every new card, whoever added it, so it can match. A route that only handles status events goes at the end. A project with no route left that places a card files it in the default board's first phase. Under the [intake order](#intake-order) evaluator there is no default board: an item no board's rules take is Not routed instead.

**Trust only decides where a card arrives.** Once a card is moved out of Intake, later input on it runs like on any card: a maintainer's push re-reviews an outside author's pull request. A phase that should only auto-start for trusted authors says so in its `autoStartWhen` (`item.trusted equals true`). An outside author's pull request linked to someone else's card is the exception: nothing runs on it until a person makes it the card's working pull request. Runs on untrusted cards still use their own isolated memory.

**Route shape.**

| Field     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | Up to 120 characters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `enabled` | Defaults to `true`. Disabled routes are skipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `on`      | The board events the route handles: `work_item.created` (the default: new issues and pull requests), `work_item.opened`, `work_item.reopened`, `work_item.updated`, `work_item.closed`, `pull_request.opened`, `pull_request.reopened`, `pull_request.updated`, `pull_request.synchronized`, `pull_request.review_requested`, `pull_request.merged` and `pull_request.closed`. Each at most once. `work_item.commented` and `work_item.edited` are activity, which never moves a card, so a route can't name them.                                                                                                                                                                                                                                                                                                                                                   |
| `when`    | A rule over the card's facts (the same format as `autoStartWhen`). `null`, the default, matches every card. Every route can test `item.hasPullRequest` (an issue with an open pull request attached) and `item.hasIssue` (a pull request that closes or links an issue). A route that handles more than arrivals (`work_item.opened`, `work_item.created`) can also test `event.type`, `event.reason` and `card.phase` (the phase the card is in); a route on `work_item.updated` or `pull_request.updated` can test `event.labels.added`, `event.labels.removed`, `event.assignees.added` and `event.assignees.removed`. `item.key`, `item.title`, `item.state`, `source.integration`, `item.pullRequest`, `closedIssue.phase` and `closedIssue.hasPullRequest` are legacy filters: stored routes using them keep evaluating, but the editor no longer offers them. |
| `target`  | Required. `{ boardKey, phaseKey?, moveToBoardKey? }` sets where matching cards land; without `phaseKey` they land in the board's first phase. The board must be installed in the project (code or stored). For a route that files new cards (`work_item.opened`, `pull_request.opened` or `work_item.created`), the phase can't be terminal; any other phase of the board works, even one the first phase can't move to. A route that only moves existing cards can target any phase, terminal ones included. `moveToBoardKey` lets a route on `boardKey` that names none of those events send them to `phaseKey` on another installed board (see [Status events](#status-events-move-existing-cards)). The retired `joinClosedIssue` field is refused (`422 invalid_intake_route`).                                                                                 |

Routes are evaluated in `position` order (0 first). Rules can test the [card facts](#phase-runners-automatic-starts-and-exit-tools) phase rules test, `source.repository` and `item.labels` among them. For pull requests, routes can also test `pullRequest.closesIssue` (`true` when the body closes an issue that has a usable card), `closedIssue.phase` and `closedIssue.hasPullRequest` (that card's phase and whether it already carries a pull request). These three are route-only: phase rules can't use them. On the `pull_request.opened` a linked pull request sends its card, `closedIssue.*` describe the card as it was before the pull request linked. A card already in its review phase doesn't start a second review when another pull request links: the review in progress keeps its pull request. That's why the default rule requires `closedIssue.hasPullRequest` to be `false`. `item.trusted` is `true` when the card carries an `authorTrusted: true` or `factoryAuthored: true` stamp. GitHub and GitLab stamp `authorTrusted` from the author's repository permission, and a stamp that is missing counts as untrusted.

**Placement.** When an integration files a new card, or a card is created without naming a board (the `factory_create_work_item` tool, or `POST /web/factory/projects/:id/work-items` without `board`), the first enabled route that matches the card and whose board can take it decides where the card lands. On the built-in boards, a pull request lands on Work only in Intake or Review and Review takes only cards with a pull request; a route a card can't take is skipped and the next one is tried. If the route's phase no longer exists, or can no longer be reached from the first phase, the card lands in the first phase. A card routed to a later phase enters the first phase and then moves on through the transition service as a system move, recorded in the card's history. The route makes this move, not a person, so it gives no consent to start work; a run the phase asks for still needs a person unless the phase starts on its own (`autoStart`). A board whose transition policy refuses system moves refuses the route, and the card is not filed. The board and phase an integration's rule names don't count: every integration files a new card in the default board's first phase, and the routes take it from there. If no route places it, it stays there. The default board is Work; a project without a Work board (one an app gave only its own boards with `upsertBoard`) uses its first board in catalog order instead, so its arrivals are still filed and placed by its routes. A project with no boards at all files nothing, and refuses cards created without a board, until a board is installed.

A card a route placed records the route's id in its `intakeRouteId` metadata and stays on that board afterwards: a GitHub label change, a reconcile that replays a known issue, and rebinding the card's source all leave it there (its labels still update). An edited route moves no existing card. If filing a card stopped partway (it entered the board's first phase but the move to the route's phase failed), the retry keeps the card on that board: it moves to the phase the route names now, or stays in the first phase when the route was deleted, disabled or pointed at another board. An explicit placement wins over routes, for example:

- a code board's event handler returning a decision with `skipRules`;
- a child card a board's own rule files;
- a board named when the card is created. The board's **New card** button always names its board, so routes never place cards made there.

A pull request routed to a board with a [pull request loop](#the-pull-request-loop-on-any-board) is reviewed there; on a board without one, review requests and pushes do nothing to its card.

#### Intake order

Each board owns its intake rules: a rule places cards on its own board only, and each board has at most 100. A project also keeps an **intake order**, separate from the sidebar order: the order its boards are asked to take a new item. Intake asks each board in that order, and inside a board its rules top to bottom; the first enabled rule that matches and whose phase can take the card decides. Nothing names a board to fall back to. An item no board takes is **Not routed**: no card is filed, and the item is kept with the reason so an admin can fix a rule and route it again. A card created without a board that no board takes is refused with `intake_board_required` (422), so the person picks the board; `factory_create_work_item` takes that board as `board`. While the intake rules can't be read (stored boards unavailable), arrivals wait and retry, and a card created without a board is refused the same way.

Every project files new items this way. Older releases had a second evaluator, `route-list`, that filed an item no rule took on the default board's first phase; it is gone, and `FACTORY_INTAKE_EVALUATOR` is no longer read (Factory logs a warning when it is set). On such a project, an item no rule takes is now Not routed: check `GET .../intake-order` and the project's rules before upgrading, and keep a catch-all rule such as `Everything else goes to Work › Intake` where unmatched items should still get a card.

Until an admin sets it, a project's intake order is derived from its rules: boards by the position of their first enabled rule that places new cards, then boards with no such rule, in sidebar order. A project whose rules for each board sit together routes exactly as before. A project whose rules interleave boards can route differently. While the order is derived, every rule write (create, edit, delete, reorder, or deleting a board with rules) derives it again. Setting the order with `PUT .../intake-order` fixes it: rule writes no longer change it. A board created later goes into the order just above the first board whose rules end in an enabled rule with no condition (a catch-all), or last when no board has one. Deleting a board deletes its rules, each with a `factory.intake_route.deleted` audit entry carrying `cause: "board_deleted"`, and drops it from the order.

| Request                                                                    | What it does                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /web/factory/projects/:id/intake-routes?boardKey=…`                   | One board's rules, in their order.                                                                                                                                                                                                                                                                                                                                           |
| `POST /web/factory/projects/:id/intake-routes/reorder`                     | With `boardKey`, `ids` names every rule of that board; they swap among the places that board's rules hold, and other boards' rules stay put. Admin only.                                                                                                                                                                                                                     |
| `PATCH /web/factory/projects/:id/intake-routes/:routeId`                   | A `target.boardKey` other than the rule's own board is refused with `intake_route_board_fixed` (422).                                                                                                                                                                                                                                                                        |
| `GET /web/factory/projects/:id/intake-order`                               | The boards in intake order, and whether the order is `derived` or `explicit`.                                                                                                                                                                                                                                                                                                |
| `PUT /web/factory/projects/:id/intake-order`                               | `{ boardKeys }`, every board once (a missing or extra board is refused with `intake_order_set_mismatch` (409), a repeated one with `invalid_intake_route` (422)); Admin only. The retired `evaluator` field is refused with `invalid_intake_route` (422). Every accepted `boardKeys` request is audited as `factory.intake_order.updated`, even when the order is unchanged; |
| `GET /web/factory/projects/:id/intake/not-routed`                          | Items no board took and nobody has filed since, oldest first, with the reason. Paged: `limit` (default 50, at most 100) and `cursor`, the `nextCursor` of the page before (null on the last).                                                                                                                                                                                |
| `POST /web/factory/projects/:id/intake/not-routed/:decisionId/route-again` | Runs intake for the item again. Refused with `intake_not_routed` (422) while no board's rules take it; otherwise 202, and the dispatcher files it where the rules say. Admin only; audited as `factory.intake.routed_again`.                                                                                                                                                 |
| `GET /web/factory/projects/:id/intake/skipped`                             | Each card-move rule that matched but was skipped because its target couldn't take the card, in the last 30 days: `routeId`, `count`, and the newest skip as `latest`.                                                                                                                                                                                                        |

Every arrival's decision (placed or Not routed) is recorded. Once a card is filed for an item, by Route again or by a later delivery a fixed rule takes, its Not routed record is resolved and leaves the list.

#### Checking intake rules before they file anything

A rule that never fires, because an earlier board takes everything it would match, can't be spotted by reading the rules. Two requests show it on real items, using the code filing uses, so they answer exactly what filing would. Neither files a card, records a decision, writes an audit entry, or writes to a provider.

| Request                                         | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /web/factory/projects/:id/intake/dry-run` | Runs the rules over the project's newest 200 items: its cards from a source plus the Not routed items nobody filed since, from their stored facts, without fetching anything. Per board and per rule: the items it takes, the items it matched that an earlier board or rule took (`lost`, by the board that took them), and `filed`, the cards it actually filed in the last 30 days. Also the items no board takes, and per item where it lands and every rule that matched. |
| `POST /web/factory/projects/:id/intake/test`    | "Where would this go?" for one item: `itemId` (a card's or a Not routed item's id) or `url`. Answers where it lands, or why nothing takes it, and what every rule on every board answered: `took`, `lost` (with the rule that took it), `no_match` (with each failed condition and the item's value for it), `phase_refuses`, or `disabled`.                                                                                                                                   |

Both take unsaved edits: `boards` replaces the named boards' rules with drafts (other boards run their saved rules) and `order` replaces the intake order. With either, the dry run also reports `changed`, how many items land on a different board or phase than under the saved rules, and each item's `before`. Any member can run the saved rules; unsaved edits need the role that edits rules (organization admin).

A draft is held to the checks saving it faces: an order that misses or invents a board is refused with `intake_order_set_mismatch` (422), and two rules sharing an `id` with `intake_draft_rule_id_repeated` (422). A `url` already on a card, as its own source or one it holds since (such as a pull request linked to an issue card), reads the card's stored facts. A recent Not routed item's `url` is read again from its provider when it can be, since a label or a reopen takes it in again with the facts it has now; otherwise its stored arrival answers. A rule that files only issues (`work_item.opened`) or only pull requests (`pull_request.opened`) answers `no_match` for the other kind, with the `source.kind` it saw as the failed condition. Any other URL is read once from its provider, and only from a GitHub repository or GitLab project linked to this project, with that link's credentials; a URL for one that isn't linked is refused with `not_linked` (422) before anything is fetched. A fetched pull request is tested as a new arrival; if it closes an issue with a card, or comes from a card's branch, filing joins it to that card instead, which `note` says. Linear, Jira and incident.io items are tested from recent items by `itemId`.

On a card, the tester also replays card moves. It sends the card's 10 newest status events (`opened`, `updated` with the labels and assignees that changed, `reopened`, `closed`, and the pull request events), plus one `event` sent in the request to try, through the card-move rules on the card's board, replayed against the card's current phase and facts. Pending `updated` events replay as the dispatcher acts on them: a burst is folded into its newest event with the dispatcher's own fold, and one whose labels and assignees end where they started answers `ignored`. An update that already acted replays as it was folded then, not with newer updates folded in. The tester reads the card's 200 newest decisions; an update whose burst may reach back past them answers `unknown` instead of guessing. Each answers `moves` (to which board, phase and rule), `stays` (no rule takes the event, so the card stays where it is; a merge or close is no exception), `rule_default` (a route sends a pull request event's card where the integration's own move does, so that move applies with its message and re-entry; also a merge or close queued before this release with a move of the integration's own; `phase` names it), `ignored` (the event can't move a card in its state, such as reopening one that isn't finished) or `unknown`, and lists what every rule answered: `took`, `lost`, `no_match` with the failed conditions, `skipped` (its target board or phase can't take the card) or `disabled`. The dispatcher moves cards through the same code, so a replay of a pending event answers what the dispatcher will do with it. A URL finds the card holding that item in any form that names it: another tab of a pull request (`/files`, `/diffs`), a query string, `www.` or a different case. Sending an `event` for an item with no card is refused with `intake_event_needs_card` (422).

Stored facts are what Factory last saw of the item, so a dry run can differ from live data the provider changed since. A pull request's `closedIssue.*` facts come from the issue it closed at the time it arrived and aren't kept, so the dry run reads pull requests without them.

#### Status events move existing cards

Every integration reports issue status changes with the same names: `work_item.opened` when an issue is first seen, `work_item.closed` when it closes, and `work_item.reopened` when it reopens (GitHub and GitLab; Linear, Jira and incident.io report opens and closes only). A reopened GitHub or GitLab issue, pull request or merge request with no card is filed like a new one. A close carries `event.reason`: `canceled` for GitHub's "not planned" and "duplicate" and for Linear, Jira and incident.io canceled states, `completed` otherwise (GitLab closes are always `completed`).

When one of these arrives for a card that already exists, the first enabled route on the card's board whose `on` names the event and whose `when` matches the card and the event moves the card to the route's phase:

- The move is a system move made by the route, recorded in the card's history (`by: intake-route:<routeId>`) and in the audit log (`factory.work_item.stage_moved` with `cause: event_route`, made by actor `intake-route:<routeId>`).
- The move clears the card's armed autonomy. A provider event is not a person's go-ahead, so the move alone does not start a run: whether the phase's run starts is the phase's call (next bullet).
- It skips the board's `nextPhases`, so a reopened card can leave Done. It still checks that the phase exists and that the board's card lanes take the card (an issue card enters Review only once it has a pull request).
- It can move the card into any phase, working ones such as Triage included. On a board with a pull request loop, a pull request card still enters only the review phase among working phases. The phase's run then starts when the phase has `autoStart` (and a matching `autoStartWhen`), or when it re-reviews a pull request Factory opened; otherwise it is proposed for a person to approve. Give Triage `autoStart` to have a reopen route into Triage re-run Triage straight away.
- A move into a working or resting phase waits for a run in flight on the card to end, then moves the card. While it waits it goes back to the queue, so it never holds a dispatch slot.
- The source's last status wins. When an issue is closed and reopened before Factory applies the close, the close is dropped and the card stays where it was.
- A move into a terminal phase doesn't wait: it runs terminal cleanup like any other, so a session still running on the card is aborted at once, as a close always has.
- A close moves only an unfinished card, and a reopen only a finished one. Redelivered or reconciled webhooks move the card once.

Pull request events (GitHub and GitLab) work the same way, with these differences:

- The integration's default pull request rule decides first, then hands its move to the routes: a route on the card's board naming the event sends the card to the route's phase instead. A route that targets the phase the rule already chose keeps the rule's move whole, its message and its re-entry (a push re-enters Review to restart the pass) included. A rule that moves nothing (an older pull request merging while a newer one is open) leaves routes out of it. Only routes move a card on `pull_request.opened`, `pull_request.synchronized`, `pull_request.review_requested` and `pull_request.updated`: when no route on the card's board names the event, or none enabled matches the card, the card stays where it is.
- On a board with no pull request loop, a merge or close of a pull request's own card goes to the routes alone; without a route naming it the card stays put.
- A merge or close moves only an unfinished card. `pull_request.opened`, `pull_request.synchronized` and `pull_request.review_requested` move finished cards too, so a done pull request is re-reviewed on a push as before.
- Merges and closes move a card only where a route takes it: disabling the merge route leaves a merged card where it is. A close of a pull request linked to an issue's card moves it where a route takes it; the default close route asks for `pullRequest.working`, so an outsider's linked pull request nobody picked settles nothing about the card.
- Pull request events never drop one another: each concerns its own pull request.
- `pull_request.reopened` (GitHub) moves a card only where a route on its board names it; there is no default move. Like `synchronized`, it moves the card whatever its phase.

Only routes on the card's own board apply; a route naming another board is skipped. A route on the card's board with `moveToBoardKey` sends the card to that board's phase, keeping the same card: the old phase's session sandbox stops, the target phase's runner starts, and the old board's `nextPhases` don't matter. The target board must take the card (its phase exists and its lanes take the card), otherwise the route is skipped and the next one is tried; the skip is kept in the project's intake decision log as a `rule_skipped` entry naming the route, the target board and why. A move to another board fires no further routes, so two boards whose rules send cards to each other move a card once per event. For issue status events (`work_item.closed` and `work_item.reopened`), a route on the card's board that names the event owns it even when it is disabled or its `when` doesn't match: the card stays put. Pull request events behave the same: a card no enabled route takes stays where it is. To stop closes from moving Work cards, disable or delete both close routes.

A board that switches an event off keeps routes out of it: `null` on the card's board handler for `issueClosed`, `issueReopened`, `issueCommentCreated` and so on means the event moves nothing for that card. A board handler that returns no decision leaves the built-in handler, if the event has one, as the fallback, and its move goes to the routes as usual. A board handler that wraps or returns the stock close move is the same: that move still goes to the routes, as the stock handler's own would.

#### Label and assignee changes move existing cards

`work_item.updated` and `pull_request.updated` fire only when an item's labels or assignees change; title, body and draft edits never do. They carry what changed in `event.labels.added`, `event.labels.removed`, `event.assignees.added` and `event.assignees.removed`, so "move to Ship when `ship` is added" is `event.labels.added contains ship`. An issue's change reports `work_item.updated`; a pull or merge request's reports `pull_request.updated`, whether it has a card of its own or is attached to an issue's card. Don't confuse the board event `pull_request.updated` (a label or assignee change) with the provider rule key `pullRequestUpdated`, which is a push to the pull request and fires the board event `pull_request.synchronized`.

- An update moves a card whatever its phase, like `synchronized`; use `card.phase` to move only from one phase.
- Changes Factory itself makes (the card's own session, through the Factory app) while the card's run is in flight are held and evaluated once when the run ends, as one combined update. "After Triage labels it, move it" works without racing the agent. The dispatcher checks for the run end about every 10 seconds, so a held update lands within about 10 seconds of the run ending.
- Changes from people and other sources aren't held for the run: they're evaluated about 5 seconds after the last change, with several changes to one item in that window combined into one update. Like every route move, a move into a phase that isn't terminal still waits for a run in flight to end; a move to a terminal phase goes at once.
- A combined update carries the net change: adding `bug` and removing it again is no change, and nothing fires.
- An update never cancels a close or reopen, nor is cancelled by one.
- A rule moving a card changes the card, not the source, so it never produces an update. Factory's own status labels (`status: needs approval`, `status: auto-triaged`) are bookkeeping in the same way: adding or removing them never counts as a change, whoever does it.
- An update to an item with no card runs intake only when intake turned the item away (Not routed). GitHub and GitLab check the item's Not routed record: an open issue or pull request no board took that is later labelled to match a board's rule lands on that board, and its record is resolved. A closed one stays unfiled. Linear, Jira and incident.io already run intake for an item with no card on every sync that sees it change.

| Provider    | `work_item.updated`                                         | `pull_request.updated`         | Held for the card's run                                   |
| ----------- | ----------------------------------------------------------- | ------------------------------ | --------------------------------------------------------- |
| GitHub      | issue `labeled`, `unlabeled`, `assigned`, `unassigned`      | pull request, own or attached  | when the Factory app made the change                      |
| GitLab      | issue hook whose `changes` carry labels or assignees        | merge request, own or attached | when made as the user Factory's GitLab connection acts as |
| Linear      | a sync whose labels or assignee differ from the last sync's | no                             | never: polling can't tell who made the change             |
| Jira        | same as Linear                                              | no                             | never                                                     |
| incident.io | same as Linear                                              | no                             | never                                                     |

Linear, Jira and incident.io diff each sync against the labels and assignee the previous sync recorded on the card. The first sync after upgrading only records them, so existing cards don't all fire at once. Each sync records when the provider last changed the item, in the same write that queues the update, so a sync older than the one recorded, or one racing a newer sync, never rolls the card's labels back or reports a change in reverse. GitLab does the same with each hook's `updated_at`, and a redelivered hook writes nothing.

#### Activity reaches the card's session

A new comment on a card's GitHub or GitLab issue, or an edit to its title or description, tells the session working the card, with pointers only:

```text
New comment by @alice on acme/repo#42: https://github.com/acme/repo/issues/42#issuecomment-100
acme/repo#42 was edited by @bob (untrusted author): https://github.com/acme/repo/issues/42
```

The message never carries the comment's body or the issue's title: the session follows the link to read it. Authors without write access are marked `(untrusted author)`. Factory's own GitHub comments are skipped, and so are edits to an existing GitLab comment. An idle session is woken by GitHub activity from a trusted author. Activity from an untrusted author never wakes a session, and neither does GitLab activity: GitLab deliveries don't say whether Factory wrote a comment, so a session could otherwise wake itself with its own comments. That activity is sent as a `low` priority notification, which never starts a run: it waits in the session's notifications, and the session's next run is told it is there. Otherwise, activity while it is busy waits as one notification per card and kind of activity, counting how many arrived. A card nobody is working drops the message. Nothing starts: Triage still runs once. The card's feed shows the comment either way.

**Routes.** Reading needs a signed-in user of the project's organization. Changes need an organization admin when auth is enabled. Deleting or reordering routes renumbers the routes after it and bumps their `revision`, so an update sent with an older `expectedRevision` is refused with 409 and must be retried with the current one. Changes are recorded in the audit log as `factory.intake_route.created`, `updated`, `deleted` and `reordered`.

| Method   | Path                                                                  | Body                                                       | Result                                                                                                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`    | `/web/factory/projects/:id/intake-routes`                             | —                                                          | `intakeRoutes` in order.                                                                                                                                                                                                                                                       |
| `GET`    | `/web/factory/projects/:id/intake-routes/:routeId`                    | —                                                          | The route.                                                                                                                                                                                                                                                                     |
| `POST`   | `/web/factory/projects/:id/intake-routes`                             | The route.                                                 | `201` and the route, added at the end. `422 unknown_board`, `unknown_phase` or `terminal_phase` for a target cards can't land on; `422 invalid_intake_route` for a bad `on` or a `when` testing `event.*` on a placement-only route. `409 intake_route_limit` past 100 routes. |
| `PATCH`  | `/web/factory/projects/:id/intake-routes/:routeId`                    | The fields to change, plus `expectedRevision`.             | The route.                                                                                                                                                                                                                                                                     |
| `DELETE` | `/web/factory/projects/:id/intake-routes/:routeId?expectedRevision=n` | —                                                          | `204`.                                                                                                                                                                                                                                                                         |
| `POST`   | `/web/factory/projects/:id/intake-routes/reorder`                     | `{ "ids": [...] }`: every route of the project, once each. | The routes in their new order. `409 intake_route_set_mismatch` if the list differs from the project's routes.                                                                                                                                                                  |

A stale `expectedRevision` is refused with `409 revision_mismatch`. Each route reports `problems`, for example when its board has since been deleted. Such a route places no cards.

```bash
# Send issues from trusted authors straight to Triage.
curl -X POST "$FACTORY_URL/web/factory/projects/$PROJECT/intake-routes" -H 'content-type: application/json' -d '{
  "name": "Trusted issues to Triage",
  "when": { "operator": "AND", "conditions": [
    { "field": "item.trusted", "operator": "equals", "value": true },
    { "field": "source.kind", "operator": "equals", "value": "issue" }
  ] },
  "target": { "boardKey": "work", "phaseKey": "triage" }
}'

# Send issues closed as not planned to Done, too, instead of Canceled.
curl -X PATCH "$FACTORY_URL/web/factory/projects/$PROJECT/intake-routes/$CLOSED_CANCELED_ROUTE" -H 'content-type: application/json' -d '{
  "target": { "boardKey": "work", "phaseKey": "done" },
  "expectedRevision": 1
}'

# Send reopened bugs back to Triage to run again. A new route is added at the end, after the
# default reopen route that matches every reopen, so then move it ahead of that one with
# POST .../intake-routes/reorder.
curl -X POST "$FACTORY_URL/web/factory/projects/$PROJECT/intake-routes" -H 'content-type: application/json' -d '{
  "name": "Reopened bugs re-run Triage",
  "on": ["work_item.reopened"],
  "when": { "operator": "AND", "conditions": [
    { "field": "item.labels", "operator": "contains", "value": "bug" }
  ] },
  "target": { "boardKey": "work", "phaseKey": "triage" }
}'

# Let outside authors' issues go where the other routes send them, instead of Intake.
curl -X PATCH "$FACTORY_URL/web/factory/projects/$PROJECT/intake-routes/$DEFAULT_ROUTE" -H 'content-type: application/json' -d '{
  "enabled": false,
  "expectedRevision": 1
}'
```

### Platform GitHub and the GitHub app on Connect

`PlatformGithubIntegration` serves each organization through one of two GitHub Apps:

- **The Mastra GitHub App** (the default). Factory reaches GitHub through the platform's GitHub routes, as before, and still reads the App's webhooks from each linked repository's platform event log.
- **The GitHub app on Connect**, after an organization admin switches. It is the Mastra Connect `github` integration, with one connection for each GitHub account it's installed on. Factory calls GitHub directly with the app's installation token, and what Factory writes is posted as **Mastra Factory**. The exception is a Review session's verdict: GitHub doesn't let an app approve a pull request it opened, so it posts with the organization's reviewer token (or its worker token when there's no reviewer token), as on the Mastra GitHub App. Without either, it posts as the app, and an approval of Factory's own pull request is refused.

  Factory receives the app's webhooks from the Mastra events service, for the project in `MASTRA_PROJECT_ID`. Each replica keeps its position in memory and starts at the newest event, so events published while it was down aren't replayed: the reconcile sweeps repair cards and pull requests, but a comment missed that way doesn't wake a session.

While Factory reviews a pull request, it shows the review in the pull request's Checks tab as well as in its review-status comment. The check is named after the reviewer (`Factory review`, or `<FACTORY_REVIEW_STATUS_NAME> review`). It is in progress while the review is queued, running or waiting to retry, and ends as a success when the review moves the card on and neutral otherwise: a review that sends it back, a failed run, or a cancelled run, whose reason is in the check's summary. A Factory review therefore never fails a required check. The check stays on the commit the review started on, and a check left open on an older commit, because the pull request moved on or a newer review replaced the run, is closed as skipped. This works with either app and with a self-managed GitHub App that has the `checks: write` permission. Without that permission, the comment is still posted, and for an hour after GitHub refuses a check, Factory publishes only the checks that end a review for that installation.

A verdict published through `source_control_review_change_request`, as Work's Review does, can carry a merge risk: `mergeRisk: { level, reason }`, where `level` is `minimal`, `low`, `moderate`, `high` or `critical`. It rates the change, not the findings, so an approved change can still have a high merge risk. It is information only: a verdict with a missing or malformed rating is published without it.

The reviewer opens the body with `## Verdict: approve` or `## Verdict: request changes`, then `Reviewed head: <sha>`, which Factory checks before it posts. On GitHub, the published review shows them as a heading with a small animated picture, the merge risk as five lines, and the head as a note at the end. The same facts stay at the top as hidden lines (`<!-- Verdict: approve -->`) for agents and scripts. A phase that publishes with `gh` keeps the plain `## Verdict:` body, so read both forms. Elsewhere, Factory keeps the body as written and adds the merge risk as one line of text.

The pictures come from a fixed commit of this repository. To serve them from your own host, copy `packages/playground-ui/src/domains/factory/review-status/assets` there and set `FACTORY_REVIEW_ASSETS_BASE_URL` to its URL.

`MASTRA_PLATFORM_GITHUB_POLLING_ENABLED` (default `true`) and `MASTRA_PLATFORM_GITHUB_POLLING_INTERVAL_MS` (default 20 seconds) control the Mastra GitHub App's event poller. One replica polls at a time, and each repository's cursor advances past an event once it's handled. In both modes, the reconcile runs hourly, the sweep for pull requests that opened while events were missed every five minutes, and the Dependabot sync every fifteen. `MASTRACODE_PLATFORM_GITHUB_RECONCILE_INTERVAL_MS`, `MASTRACODE_PLATFORM_GITHUB_PR_RECONCILE_INTERVAL_MS`, `MASTRACODE_PLATFORM_GITHUB_ISSUE_RECONCILE_INTERVAL_MS` and `MASTRACODE_PLATFORM_GITHUB_PR_DISCOVERY_INTERVAL_MS` change their cadence.

**Switching an organization.** In **Settings → Source control**, an organization admin installs the app on every GitHub account Factory uses, then chooses **Switch**. The switch is allowed only once the app can reach every repository linked to a Factory project. Until then, the page lists what's missing: the app, an account, or a repository. Connecting the app through Factory links the new connection to the Factory project. If the organization already connected the app through Mastra Connect elsewhere, the page offers that connection instead, and **Use** links it to the Factory project without installing the app again; onboarding offers it the same way. The switch moves the organization's installations and repositories onto the app by GitHub repository id, so project links, cards and sessions carry over. It runs in one transaction, and running it again is a no-op. Afterwards, accounts the app is installed on are picked up when Source control loads, as the Mastra GitHub App's are. The API is `GET` and `POST /web/integrations/platform/github/switch`, and `POST /web/integrations/platform/github/switch/connections` with `{ "connectionId": "..." }` to use an existing connection, all for organization admins only. Only the organization's own active `github` connections can be used, not a person's. A connection belongs to the organization that connected or used it through Factory: other organizations on the same Factory aren't offered it, and its accounts and repositories never show up in their switch, Source control or intake, unless they hold the same GitHub account on the Mastra GitHub App.

The switch is one-way: there is no switch back, and the Mastra GitHub App is being retired, so every organization moves to the GitHub app. If the app's connection breaks afterwards, Factory can't reach that account's repositories until it's fixed, and its GitHub calls fail with an error naming the account. To fix it, an organization admin opens **Manage** in **Settings → Source control** and reconnects the connection in the Factory's Mastra project, or installs the app on the account again from Source control. A reinstalled app gets a new installation id; Factory picks it up the next time a token is refused, so project links, cards and sessions keep working.

**Setting GitHub up.** Factory sets GitHub up only on the GitHub app: the Mastra GitHub App isn't shown, installed or managed from onboarding or Settings, and `GET /auth/github/connect` answers `410 { "error": "legacy_github_app_retired" }`. Until it switches, an organization's existing Mastra GitHub App installations keep working but don't count as connected in onboarding. An organization admin installs the app (or uses an existing connection). With nothing on the Mastra GitHub App to move, Factory switches on its own once the app reaches everything; otherwise the admin confirms the switch, in onboarding or in Settings. A member who isn't an admin is told an admin connects GitHub.

**Acting as a person.** After the switch, a person can connect their own GitHub account in **Settings → Connected accounts**, either through the GitHub app or by pasting a personal access token. A connection takes precedence over a token. Then:

- Factory's writes are made by the app, never as the person: pull requests, merges, issues, comments, review dismissals and reviews are posted by Mastra Factory. The exception is a Review session's verdict, which posts with the organization's reviewer or worker token, as described above. Each starts with `> Opened by @<GitHub login>` when the person's login is known, and has no such line otherwise (the Mastra GitHub App uses the person's display name first), and a pull request is assigned to the person who opened it. Factory's own writes never come back to it as a person's, and its verdict reviews stay its own to dismiss.
- the person's account is used only to change their own pending review, which nobody else can see.

**Sandbox tokens.** After the switch, an agent sandbox gets an installation token scoped to its session's repositories (at most 10) with Factory's usual permission set, minted by the platform. A sandbox never gets a token for the whole installation.

Factory recognizes its own writes by the app's login. `MASTRA_FACTORY_GITHUB_APP_SLUG` (default `mastra-factory`) overrides it for a deployment with a differently named app.

### GitHub event rules

GitHub, GitLab, Linear, Jira and incident.io integrations take no `rules` option, and neither does `platform.github` on `MastraFactory`: passing one throws at construction, so a deployment that filtered intake in code never boots and quietly starts filing everything. Which items become cards, and where they go, is decided by the project's [intake routes](#intake-routes). To file only issues labelled `factory`, give the board a route with the condition `item.labels contains factory`. The default `Everything else goes to Work › Intake` route also takes every item the routes above it don't, so narrow or disable it too. An item no route takes is then Not routed and gets no card.

A board can still change how its own cards react to an event with `events` in its definition; see [Board event rules](#board-event-rules).

Triage runs once per card: the built-in handlers ignore issue edits and comments (`issueEdited`, `issueCommentCreated`, `issueCommentEdited`, `issueCommentDeleted`, and GitLab's `issueUpdated` and `issueCommented`), so a person moves the card into Triage or starts the run to triage again.

`platform.github` applies only to the integration the factory installs itself. An explicit `github` entry in `integrations` takes precedence and makes the key a no-op; the factory warns rather than ignoring it silently, and warns the same way when no Platform credentials and no explicit GitHub integration are present.

`MastraFactory({ configVersion })` supplies the deployment-owned label recorded on transition audit events and passed to rule handlers; it is not ingress identity and does not change delivery replay semantics.

A delivery that concerns two cards is evaluated once per card, each under its own ingress identity: every decision is committed against one card, at that card's revision. A merged pull request is the standard case — its own card closes, and the built-in `pullRequestMerged` rule moves the Work item that wrote the code to Done. If that Work item has another pull request open, it stays where it is and its session is told which pull request is still out. An opening pull request is evaluated the same way. The arrival is evaluated with `pullRequestIntake` set and, when a home card exists, `pullRequestHome` naming it; the built-in `pullRequestOpened` then attaches the pull request to that card (`upsertLinkedWorkItem` with `attachTo`) or files its own card. The authoring item is then answered in a second evaluation of its own (`pullRequestIntake` unset), which is where a handler places the item that is now out for review. On the authoring item's evaluation it moves that Work item from Building to Review when the pull request is open and comes from a trusted author or from Factory; otherwise it returns nothing.

### GitHub CLI authentication in Factory sessions

Factory offers `github_refresh_token` to sessions backed by an authorized GitHub repository, including Slack sessions that have no repository ID in controller state. The tool is visible before the sandbox starts, but it only works once the sandbox is running. Chat-only and GitLab-backed sessions do not get the tool.

If a sandbox `gh` command fails authentication, run `github_refresh_token` and retry the failed command. It reloads the organization's stored GitHub credential into that sandbox (or obtains repository access when no personal access token is configured); it does not rotate or renew an expired or revoked personal access token. Replace an invalid token in Factory's GitHub integration settings before retrying. The tool does not refresh GitLab credentials or return the GitHub token.

### GitLab intake and source control

Direct deployments can use either a GitLab Personal Access Token or Group Access Token. Both authenticate the GitLab API and Git-over-HTTPS in the same way; the difference is reach: a personal token follows the user's accessible projects, while a group token is limited to its group and subgroups. Configure the token with `api` and `write_repository` scopes so Factory can manage issues and merge requests, clone repositories, and push session branches.

```typescript
import { GitLabIntegration } from '@mastra/factory/integrations/gitlab/integration';

const gitlab = new GitLabIntegration({
  accessToken: process.env.GITLAB_ACCESS_TOKEN,
  accessTokenType: 'group', // Or 'personal'. Defaults to 'personal'.
  baseUrl: 'https://gitlab.example.com', // Omit for gitlab.com.
  webhookSecret: process.env.GITLAB_WEBHOOK_SECRET,
});
const factory = new MastraFactory({ storage, integrations: [gitlab] });
```

With no constructor options, the integration reads `GITLAB_ACCESS_TOKEN`, `GITLAB_ACCESS_TOKEN_TYPE` (`personal` or `group`), `GITLAB_BASE_URL`, and `GITLAB_WEBHOOK_SECRET`. See GitLab's [access-token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [personal token](https://docs.gitlab.com/user/profile/personal_access_tokens/), and [group token](https://docs.gitlab.com/user/group/settings/group_access_tokens/) documentation when creating the credential.

`GITLAB_BASE_URL` must use HTTPS. Plain HTTP is accepted only for loopback development instances (`localhost`, `127.0.0.0/8`, or `::1`), where the access token is sent without transport encryption.

Linking a GitLab repository imports its open issues and merge requests (up to five pages each). Without a webhook, the reconcile sweep discovers later items and records changed merge-request heads: every five minutes by default (`MASTRACODE_GITLAB_RECONCILE_INTERVAL_MS`), it lists the open, non-draft merge requests of each linked repository and the issues of each selected source routed to a Factory, up to five pages each, whether or not a board is open. Requesting a list never files a card. The same sweep reconciles existing cards. For ongoing issue changes, comments, and merge-request lifecycle events, configure the direct project webhook with `GITLAB_WEBHOOK_SECRET`.

For a Mastra Platform/Nango connection, use `PlatformGitLabIntegration`. `MastraFactory` installs it automatically whenever Platform credentials are configured and no integration with id `gitlab` was supplied. It discovers every active connection of the organization on the Platform's `gitlab` (OAuth) integration, proxies provider requests through `/v2/connections/{connectionId}/proxy`, and polls the Platform event log for GitLab events. `MASTRA_GITLAB_CONNECTION_ID` (or the `connectionId` constructor option) is optional and only narrows discovery to one connection. An explicit integration with id `gitlab` takes precedence.

```typescript
import { PlatformGitLabIntegration } from '@mastra/factory/integrations/platform/gitlab/integration';

const gitlab = new PlatformGitLabIntegration(); // Optionally { connectionId: 'connection-id' } to pin one connection.
```

In Platform mode, issue, note, merge request and push events reach Factory by polling the Platform's event log for each connection, the same way Platform GitHub deployments do. Point the GitLab project webhook at the Platform's Nango forwarding URL, not at Factory; Platform mode needs neither `MASTRA_GITLAB_CONNECTION_ID` nor `MASTRA_GITLAB_WEBHOOK_SECRET`. The direct `/web/gitlab/webhook` route stays available when `MASTRA_GITLAB_WEBHOOK_SECRET` is set; do not point a project webhook at both Factory and the Platform, or each event is processed twice.

| Variable | Default | Purpose |
| -------------------------------------------- | ------- |
| `MASTRA_PLATFORM_GITLAB_POLLING_ENABLED` | `true` | Set `false` to stop polling the Platform event log for GitLab events. |
| `MASTRA_PLATFORM_GITLAB_POLLING_INTERVAL_MS` | `20000` | Positive polling interval in milliseconds. |

These sit next to `MASTRA_PLATFORM_GITHUB_POLLING_ENABLED` and `MASTRA_PLATFORM_GITHUB_POLLING_INTERVAL_MS` and follow the same rules. The reads are done by the deployment's Platform Connect event poller, which every Platform integration that reads a connection event log shares; it reads at the shortest interval any of them asks for. One replica polls at a time. Each connection's cursor is stored in the integration settings table and advances past an event once its handler finishes. A handler that still fails after three attempts is skipped and its integration reconciles. A connection read for the first time starts at the present, and its integration reconciles once to cover what came before. `diagnostics()` reports `pollingEnabled` and `pollingIntervalMs`.

### incident.io intake

Use `IncidentioIntegration` with an incident.io API key to intake active incidents and outstanding follow-ups:

```typescript
import { IncidentioIntegration } from '@mastra/factory/integrations/incidentio/integration';

const incidentio = new IncidentioIntegration(); // Reads INCIDENT_IO_API_KEY.
const factory = new MastraFactory({ storage, integrations: [incidentio] });
```

For Mastra Platform connections, use `PlatformIncidentioIntegration`. It discovers every active `incident-io` connection at runtime and proxies provider requests through `/v2/connections/{connectionId}/proxy`. `MastraFactory` installs it automatically when Platform credentials are present; an explicit integration with id `incidentio` takes precedence.

```typescript
import { PlatformIncidentioIntegration } from '@mastra/factory/integrations/platform/incidentio/integration';

const incidentio = new PlatformIncidentioIntegration(); // Reads Platform credentials from the environment.
```

Both integrations expose incidents and incident follow-ups as separate Intake sources. Their provider-neutral Intake items can be imported onto any installed board, including custom boards. Discovery runs every five minutes by default. The intake workflow refreshes the provider state and metadata of imported incidents and follow-ups, and files a work item for each new follow-up in a source bound to a Factory project. incident.io lists follow-ups oldest first and cannot filter them by status, so discovery reads every page of each bound source. Opening a board only reads the list. Set `MASTRACODE_INCIDENT_IO_RECONCILE_INTERVAL_MS` to a positive millisecond interval to change its cadence. Follow-up state updates map Factory completion and cancellation to incident.io's `completed` and `not_doing` statuses. incident.io does not expose Intake comments through these adapters.

### Linear workspace connections

`PlatformLinearIntegration` reads Linear through Mastra Connect. It uses every active `linear` connection linked to the Factory's Platform project (`MASTRA_PROJECT_ID`) and sends Linear's GraphQL requests through each connection's proxy, so Factory never holds a Linear token. `MastraFactory` installs it automatically when Platform credentials are present; an explicit integration with id `linear` takes precedence. Linear's webhooks reach Factory through each connection's platform event log, read by the shared Platform Connect event poller, and a reconcile runs hourly. Set `MASTRACODE_LINEAR_ISSUE_RECONCILE_INTERVAL_MS` to a positive millisecond interval to change its cadence.

Workspaces connected before Linear moved to Mastra Connect hold their tokens on the platform. Before upgrading, grant the Factory's Platform credential the `integrations:write` permission: moving a workspace and linking its new connection to the project both need it. Factory moves them onto Mastra Connect on its own: at boot, and whenever the hourly check finds one left, on one replica at a time. The move covers the whole organization and can't be undone. Factory deployments in the organization that haven't been upgraded keep serving moved workspaces through the platform's older Linear routes, so deployments can be upgraded in any order. Until a workspace has moved, Platform Linear reports it as `migration_required`; there is no fallback to the old platform routes. A failed move is retried with backoff and never blocks boot. **Settings → Work Intake** shows a move in progress, a stalled move and its reason, and any skipped workspaces; organization admins can retry it there with **Retry now**, or with a request made as an organization admin:

```bash
curl -X POST "$FACTORY_URL/web/integrations/platform/linear/migrate"
```

On a Platform server, **Settings → Work Intake** connects Linear in a Mastra Connect window. To add another workspace, choose **Add workspace** on the Linear card. A disconnected workspace with saved sources shows **Reconnect** on the Linear card; healthy ones need no action. A disconnected workspace without saved sources has nothing paused, so it has no Reconnect; authorize it again with **Connect**. Reconnecting always starts a fresh connection, because workspaces moved onto Mastra Connect can't be reauthorized in place. Choose the named workspace in Linear: if the window connects a different one, the paused row says so. When two connections serve the same workspace, Factory uses the newest.

Work Intake keeps disconnected workspaces' saved sources and routing. Their issues remain paused until access is restored. A request failure shows a retry action and does not mark the workspace disconnected. Sources from healthy workspaces remain available when another workspace's source request fails. While a workspace is out of reach, the reconcile doesn't treat its issues as deleted.

### Linear event rules

Both `LinearIntegration` and `PlatformLinearIntegration` run the built-in `issueObserved` and `issueClosed` handlers. They create intake items for observed open issues and close linked non-terminal Work items as Done or Canceled; closed unlinked issues do not create new items. Fetched issues, Linear events, and issue reconciliation all use those handlers. Treat issue titles, descriptions, and other external content as untrusted data.

### GitHub review commands

A repository maintainer with write or admin access can start a Factory review from a pull-request comment by posting the exact first-line command:

```text
@<factory-app> review
```

`@<factory-app> re-review` is also accepted. Factory resolves `<factory-app>` from its observed or configured GitHub App login (without the `[bot]` suffix), so commands are ignored until that identity is known. The command creates and starts a first review pass for a missing or Intake card (new cards are filed on Work), restarts a completed card with `factory-rereview`, and is a no-op while a Reviewing card has no recorded verdict, because a pass is pending or running. Once a verdict is recorded, the card rests in Reviewing and the command re-enters it to start another pass with `factory-rereview`. Other prose, quoted mentions, edited comments, and comments from untrusted users do not trigger a run.

### Factory tools in user sessions

A person's own Factory session (a user session) gets tools to find, file and manage the Factory's work items through its agent. Factory scopes the tools from the stored session row, never from the thread's `factoryProjectId` tag: the session must belong to a Factory in the caller's organization, and a private session only works for its owner. With authentication disabled, the shared `local` tenant applies. Sessions doing work for someone else, either bound to a work item's run or started as a side session, only get `factory_message_origin`, so they can report back and answer messages.

| Tool                            | Input                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `factory_list_work_items`       | Optional `query` (title text, `#number`, or an issue or pull request reference), `stage`, `board`, `role`, `active`, `requestedBy: 'me'`, `subscribed`, `limit` |
| `factory_inspect_work_item`     | `workItem` (id, `#number`, or an issue or pull request reference)                                                                                               |
| `factory_list_attention`        | Optional `limit` (max 50)                                                                                                                                       |
| `factory_list_audit_events`     | Optional `actor` (`me`, a user id or `agent:<threadId>`), `includeAgentRuns`, `namespace`, `actions`, `workItem`, `since`, `until`, `cursor`, `limit` (max 50)  |
| `factory_create_work_item`      | `title`, `description`, optional `repository` (`owner/name`, one this Factory links)                                                                            |
| `factory_update_work_item`      | `workItem` plus any of `title`, `description`, `repository`, `parentWorkItem` (or `null` to detach)                                                             |
| `factory_subscribe_work_item`   | `workItem`                                                                                                                                                      |
| `factory_unsubscribe_work_item` | `workItem`                                                                                                                                                      |
| `factory_transition_work_item`  | `workItem`, `stage`, optional `board` (id or displayed name), optional `rerun`                                                                                  |
| `factory_retry_decision`        | `decisionId`                                                                                                                                                    |
| `factory_dismiss_decision`      | `decisionId`                                                                                                                                                    |
| `factory_resolve_proposal`      | `decisionId`, `action` (`approve` or `dismiss`)                                                                                                                 |
| `factory_start_session`         | `prompt` (up to 8000 characters), optional `title`, optional `model`                                                                                            |
| `factory_answer_approval`       | `sessionId`, `toolCallId`, `decision` (approve or decline), optional `reason`                                                                                   |
| `factory_switch_session_model`  | `sessionId`, `modelId`                                                                                                                                          |
| `factory_signal_session`        | `sessionId`, `message` (up to 4000 characters), optional `priority` (`low`, `medium`, `high`, `urgent`; default `medium`)                                       |
| `factory_message_origin`        | `message`, optional `inReplyTo` (the message's notification id), optional `status` (`progress`, `blocked`, `done`, `failed`)                                    |

Read tools and `factory_message_origin` are available on every turn. The other tools only appear on turns a signed-in person started, so text arriving from a notification, webhook or channel can't drive them. The one exception is `factory_signal_session`: on those turns it can still message the side sessions this session started and the active sessions of work items it follows, so the session can answer the sessions it is waiting on. None of them asks for approval: they are allowed on the session when it's created, unless the person has set their own policy for the tool or for the `mcp` category.

`factory_switch_session_model` changes the model of a side, work item or review session you own in the same Factory, without recreating it. It refuses a model this server can't run. The session uses the model from its next run: a run in progress finishes on the model it started with.

`factory_create_work_item` files the card as the caller where the project's [intake routes](#intake-routes) send it, or in the Work board's first phase when no route matches (a project without Work: its first board's), stores the description that its runs start from, and subscribes the session. Name the `repository` when you know it. A run on a card that names none starts in the environment's first repository, determines from the card which repository it belongs to, and records it on the card with its first push or change request. `factory_update_work_item` sets it afterwards, like choosing a repository on the card, and also edits the title, the description and the parent item. It can't pre-approve plans: a plan waits for a person unless the board's phase auto-approves it. Both refuse a repository the Factory doesn't link, and a card synced from an issue keeps the issue's repository. Stages, the board and role sessions aren't fields it edits; stages and boards change with `factory_transition_work_item`. A session that moves a card follows it from then on, so it hears from the run the move starts. Subscriptions are stored per work item and session in the `factory_work_item_subscriptions` collection and are removed with the item, so any number of sessions can follow one item.

Every tool that takes `workItem` accepts the card's id, its `#number`, or the issue or pull request it tracks: its link (`https://github.com/acme/app/pull/12`, including links to a pull request's files or a comment), `owner/repo#12`, `group/project!7` for a GitLab merge request, or a tracker key such as `ENG-42`. A reference finds the issue's or pull request's own card first, then the card it is attached to, such as a pull request on its issue's card. A bare `#number` can belong to several repositories and prefers an issue's card, so with several repositories the link is the safe choice. A reference that matches more than one card is refused with the candidates' ids. `factory_list_work_items` takes the same references as its `query`.

`factory_transition_work_item` sends the requests the board's own buttons send, through the same rules: a move to another stage, or, with `rerun: true` and the stage the card is already in, a rerun of that stage, as **Start** does on the board. With `board`, naming another board by its id or displayed name, it moves the card to that board's stage, as dragging it there does: the card keeps its number and history, a finished card stays on its board, and only a turn a person started can make the move. Asked for the card's own stage on its own board without `rerun`, it changes nothing and says so, including whether the stage's run is waiting for approval, so "move it to review" on a card that was already reviewed doesn't start another review. On a turn a person started, the run either one starts counts as approved by that person, so a run the board was holding for approval no longer waits, and a card that already has a run in flight or queued is refused as busy, as on the board. A rerun needs a person in the turn. Its result has the card's `url`, so a chat can link the card it moved. Approving a held run with `factory_resolve_proposal` starts it as the person. Retrying a failed one with `factory_retry_decision` keeps the run's original approver and needs no person in the turn. Either one makes the session follow the run's card in the same way, and their results carry the card's `url`. Following is what lets the run's report reach the session, which can then pass the outcome on in its chat. `factory_inspect_work_item` lists the card's stage, whether it can run again, and the stages its board lets it move to next, with the keys the tool takes. When someone asks for a card's own stage work without naming a session, such as a review of a pull request that has a card, the agent moves or reruns the card, so the review is recorded on the card and posted on the pull request. A side session is for work the person asks to run in one, and for work no stage does, such as pushing fixes to a pull request or taking it over. Once a person in the conversation asks for a side session, or says not to use cards or the board, their later requests run in side sessions too, and work that follows from a side session, such as acting on what it found or fixing its pull request, goes back to that side session with `factory_signal_session`. Asking for a card wins: the agent files and starts it, and that ends the preference, so the person's later requests are routed as usual again until they ask for side sessions.

#### Messaging between sessions

`factory_signal_session` messages any other session in the same Factory that the caller can see: a work item's role session, or a teammate's session that isn't private. The message arrives as a `factory-session` notification on that session's own thread. Factory brings an offline session back online first, and the turn it wakes runs as that session's owner, with the owner's credentials, never as the sender.

How a message is delivered depends on its priority. `urgent` always delivers, even into a running turn. `high` and `medium` wake an idle session; while it is busy, `high` arrives as a summary and then in full, and `medium` waits for the current step. `low` arrives as a summary. Agents can read the full text of any notification with `notification_inbox`.

A session gets 10 delivery slots in any 10 minutes for its messages, replies and reports, together, to the same session thread; `progress` reports don't count, since they replace each other. Past the cap, the tools store the message as a deferred notification at the next free slot and say when it will be delivered, so the sender does not send it again. The notification dispatcher delivers it at about that time from whichever server process runs the dispatch, so a restart or a deploy doesn't drop it.

Limits of held messages:

- Delivery is usually about a minute late. Without a configured pubsub, a message for a session that isn't loaded also waits for this process's next 10-second dispatcher tick after the once-a-minute pass brings the session back.
- A slot counts from when the message was sent, or for a held message from its scheduled time. After the dispatcher has been down, overdue messages go out together, so more than 10 can reach one thread in 10 minutes.
- Within each batch of due messages the dispatcher reads, a thread's messages go out by priority, then age, so a sender's `high` reply can overtake its earlier `medium` message.
- A late message reaches a busy session in full, where a `high` message under the cap would first arrive as a summary. A late `low` message never wakes an idle session.
- A message can arrive twice, since two dispatch passes can pick it up. A failed delivery is retried on each pass, and after five failed attempts it is marked failed and Factory stops retrying it.
- Bringing back a session that isn't loaded needs `auth`. Without it, the message waits until something else loads the session (see [Unloading idle sessions](#unloading-idle-sessions)).
- Delivery needs a storage with the schedules domain, which every bundled storage has. Without it and without a pubsub, a message reaches its session only once that session is loaded in this process. Without it and with a pubsub, the message is never delivered, and Factory logs a warning at startup.
- If the recipient lists or searches its inbox with `notification_inbox` before the message is due, it sees the full text and the message is marked seen. That ends the scheduled delivery: the message is not delivered again and does not wake the session. Dismissing or archiving it also ends the delivery, and reading it while it is still pending delivers it at once.
- Only the messaging tools can write `factory-session` notifications. The agent controller notifications route (`POST /api/agent-controller/:controllerId/sessions/:sessionId/notifications`) answers 403 to that source.

`factory_message_origin` with `inReplyTo` answers a message. `inReplyTo` must name a `factory-session` message that reached the answering session's own thread, and the reply goes to the session and thread that sent it, never to an address the agent supplies. Each message can be answered once, and replies, reports and other notifications can't be answered, so two agents can't ping-pong. Replies arrive at `high` priority and carry an `in-reply-to` attribute. Messages and replies are recorded in the audit trail as `factory.agent.signaled`.

#### Sub-sessions

`factory_start_session` starts a side session for the caller and sends `prompt` as its first message: a standalone session with no work item, for work the person asks to run in a side session, or work no card stage does, such as an investigation or pushing fixes to an existing pull request. It uses the same repository as the session that started it. Factory stores that session on the new session's row (`origin_session_id`, `origin_thread_id`) and copies the parent's visibility. It runs on the model of the session that started it, or on `model` when one is passed. That model has to be one the session's credentials can run; an unknown or unrunnable model is refused before anything is created. When the parent has no model set, the side session keeps the Factory's default worker model.

The tool doesn't start a card's roles. A card's work starts the way the board starts it, with `factory_transition_work_item`, so the board's rules (which stage the card is in, whether it is busy) decide it, and the card's session belongs to whoever the board's runs belong to.

A side session belongs to the caller and runs with the caller's credentials. The first message runs with only the session's owner as its user, never the rest of the parent turn's context. The tool needs no approval but, like the other management tools, only appears on turns a signed-in person started.

#### Reports

A spawned session reports back with `factory_message_origin` without `inReplyTo`. A side session's report goes to the session that started it; a work-item session's report goes to every session subscribed to the item except itself. The `status` sets how the report is delivered:

| `status`   | Notification kind | Priority |
| ---------- | ----------------- | -------- |
| `failed`   | `failed`          | `urgent` |
| `blocked`  | `blocked`         | `urgent` |
| `done`     | `done`            | `high`   |
| `progress` | `progress`        | `low`    |
| none       | `report`          | `high`   |

Progress reports from one session replace each other while unread. `done`, `failed` and `blocked` reports are never replaced, so a final report can't be overwritten by a later progress update.

When a run of a work session or side session ends without a final report from its agent, Factory sends at most one itself, however the run started: the board, a person typing into the session, a wake from another session's message, or a run after a server restart. Each Factory session gets a listener when it is created. A session with an active run binding reports to everyone following its work item, including for the run that moved the item to a finished stage and so ended its own binding; a side session reports to the session that started it; a person's own session reports to nobody. When a run ends, Factory checks each recipient's thread for a final report the agent sent since the run started, and sends one itself to the recipients that lack it: `done` when the run completed, `failed` when it ended in error (quoting the error), and `blocked`, naming the tool, when the run stopped waiting for an answer or for someone to approve a tool call. A reply with a final `status` counts as the final report, and any reply counts for a completed run. A run that completes after the agent reported `blocked` is waiting for an answer, so it gets no `done`; a run someone stopped gets no report. The run that core creates when a stage-transition note is saved to an idle session calls no model and gets no report either. Once a session's last report to a follower is a `done`, Factory sends that follower no `done` of its own for later runs, so a finished session woken by comments on its pull request stays quiet. A run that took a stage's kickoff is the exception: its end is a stage's end, so Factory reports it after an earlier `done` too, unless the agent reported during the run. A board run that fails before it ever runs (no session, a configuration the run can't succeed with) reports `failed` once no retry remains. These backstop reports carry a `backstop` attribute.

A run that holds a tool call for approval stays open, so the same listener tells those sessions right away: an urgent `approval` notification names the session, the tool, its arguments and the `toolCallId`, once per call. A session that follows the work item, or started the side session, can answer it with `factory_answer_approval`, as the person signed in to it; the answer is audited as `factory.run.approved` or `factory.run.dismissed`. A tool that pauses itself for a bare yes or no, such as `submit_plan`, ends the run instead: the `blocked` report then names the session and the `toolCallId` to approve or decline the same way, while a tool that needs a typed answer is answered in its session. Whoever answers, the run carries on as the session's owner. Other people's private sessions can't be answered, and an approval whose run already ended can't be either: the tool says so, and the session can be messaged to try again.

When a followed work item changes stage, subscribers whose session is running get a `low` priority `stage` notice. A stage change never wakes an offline session; it sees the current stage in its state signal instead.

#### The `<factory-sessions>` state signal

A user session sees what it is waiting on without calling a tool. Once it has started a side session or follows a work item, each step carries a `<factory-sessions>` state signal listing:

- side sessions it started: title, session id, whether it is running, parked or idle, and the last report with its time;
- work items it follows: number, title, stage, the session working on it and whether that session is `running`, `idle` or `parked`, and the last report with its time. Following doesn't end when an item finishes; a session can unsubscribe when it's done with an item.

Running entries come first, and the list shows at most 20 rows with a "+N more" line. Side sessions idle for more than 24 hours, and items in a finished stage for more than 24 hours, drop out. Sessions the caller only messaged never appear. When the last entry goes, the signal sends "No sub-sessions or followed work items." once and then stays silent. The signal is only resent when its content changes.

Spawned sessions get a one-line signal instead: a side session sees which session started it, and a work-item session sees the item, its role, and how many sessions follow it (nothing when nobody does).

The tools take their scope as an argument rather than reading the request, so the same tool set can later be mounted elsewhere, such as an MCP server.

### Mastra Connect and your own tools in sessions

With Platform credentials and `MASTRA_PROJECT_ID`, every Factory session gets the [Mastra Connect](https://mastra.ai/docs/mastra-platform/connect) tools of each connection attached to the Platform project. Attach and remove connections in Mastra Platform, on the project's **Connect** page. The organization's other connections reach sessions only once they're attached, and a new project has none. At startup, the Platform Jira, incident.io, GitLab and Vanta integrations attach the organization's connections for their provider that the project has never had, once each: a connection removed from the project stays removed across restarts. Removed ones are listed under `detached` in the integration's diagnostics and in `GET /web/integrations/platform/:provider/connections`, and an org admin can attach them again with `POST /web/integrations/platform/:provider/link-connections`. If the Factory can't read which connections the project has had, it attaches nothing at that startup. While a Vanta connection is removed from the project, the Vanta sync waits, since a connection it can't read would make every vulnerability in it look resolved. **Settings → Tools** lists what sessions get, read from the same Platform list. Expand a connection to see its tools, resolved the way a session you start would resolve them: tools that ask for approval are marked, and tools Factory leaves out are listed with the reason. Platform deploys get both variables automatically. Anywhere else, including locally, set `MASTRA_PROJECT_ID` and `MASTRA_PLATFORM_SECRET_KEY` or `MASTRA_PLATFORM_ACCESS_TOKEN`. Attach Linear, and a Slack thread, a web chat or a work item can ask about its issues.

Sessions run these tools without asking while automatic approval is on, so only attach accounts whose actions sessions may take. When a person turns approval off, the tools follow the `mcp` permission category, except in Slack with `adapterOptions.toolDisplay: 'text'`, where every tool call is approved automatically. Tools with `delete` or `archive` anywhere in their name, in any case, are left out. That check goes by name only, so it can't catch every destructive action, such as a SQL tool running a `DROP`. GitHub and GitLab Connect tools are left out too: Factory's own source-control tools enforce repository scope and self-review, and Connect's would skip both. Every user and organization on the Factory shares the project's connections, and a connection attached for another app on the same project reaches Factory sessions too. `GET /web/integrations/platform/connect-tools` and `GET /web/integrations/platform/connect-tools/tools` back the settings page.

Connect caches the connection list for 30 seconds. When a later refresh fails, sessions keep the last list it got, including a connection removed since, until a refresh succeeds. A run with no list yet waits at most 15 seconds for one, then goes on without Connect tools, and Factory logs why. If the Platform stalls instead of failing, later runs also go without them until that listing answers or fails.

**Update a Linear issue from a Factory session.** With the Factory Linear integration connected, use `linear_list_issue_states` with an issue identifier such as `ENG-42` to see its team's status names. Then call `linear_edit_issue`, for example with `{"issue":"ENG-42","state":"In Progress"}`. You can also set `title` or a Markdown `description`. Omit fields you want to keep, or pass `description: null` to clear it. If more than one Linear workspace is attached, use the issue UUID or pass the corresponding `sourceId` from `linear_list_projects`.

Older Linear grants may still let sessions read and comment. If an edit asks you to reconnect, reconnect Linear in Settings to grant issue update permissions. Before enabling edits on a hosted Connect deployment, verify the Linear provider requests the `issues:create` scope on both new connections and reconnects in staging. Deploy the code and configure the hosted scope before inviting users to reconnect.

`tools` replaces that default with the tools you choose: a record of tools, such as an MCP server's, or a function that returns them for each run from its `requestContext`. `tools: {}` offers none. Factory doesn't filter the tools you pass: the example below includes `linear_delete_issue`, so narrow it with Connect's `allowTools` or `disallowTools`.

```typescript
import { tools as connectTools } from '@mastra/connect';
import { MastraFactory } from '@mastra/factory';

const factory = new MastraFactory({
  // ...
  tools: connectTools({ providers: ['linear'] }),
});
```

With `tools` set, **Settings → Tools** still lists the project's connections, and says sessions get tools from code: a connection reaches sessions only if your `tools` includes it, with the tools it narrows to. Each connection's tool list shows what your `tools` gives sessions from it, and tools from no listed connection, such as MCP tools, appear under **Other tools from code**. A `tools` function that reads the request sees the signed-in user's request there, not a session's. Without Platform credentials or `MASTRA_PROJECT_ID`, the page names whichever of the two is missing.

A tool named like one Factory already gives the session, such as `linear_get_issue` from a connected Linear integration, is not offered, and Factory logs that once per name. When resolving the tools you pass throws, the run fails with that error.

Factory doesn't read MCP servers from the host's `mcp.json` files, and logs a warning at startup when `~/.mastracode/mcp.json` exists. Pass MCP tools through `tools` instead:

```typescript
import { MCPClient } from '@mastra/mcp';

const mcp = new MCPClient({ servers: { tickets: { url: new URL('https://tickets.example.com/mcp') } } });

const factory = new MastraFactory({
  // ...
  tools: await mcp.listTools(),
});
```

To keep the Connect default next to your own tools, call `platformConnectTools(projectId)` from your `tools` function.

Every tool `tools` gives sessions is listed in the tool catalog (`GET /web/factory/tools`, group `custom`; Connect tools are group `connect` when `tools` is unset), so a board phase can grant it by name. A tool whose name a Factory tool already uses is skipped, and the catalog lists Factory's.

A tool can act on the change request a Review run reviews: `factory.reviewedChangeRequest(requestContext)` returns its provider, repository, number, current head and branch, or `undefined` outside a Review run bound to a change request. Its `publishCommitCheck()` publishes a commit check on the reviewed head through the project's source-control connection, and refuses, publishing nothing, when the head moved, the change request is no longer open, or the provider can't publish commit checks. A review skill you write can call a tool like this one to report its test run:

```typescript
import { createTool } from '@mastra/core/tools';
import { MastraFactory, platformConnectTools } from '@mastra/factory';
import { z } from 'zod';

const publishTestCheck = createTool({
  id: 'publish_test_check',
  description: 'Publish the test results as a commit check on the reviewed head.',
  inputSchema: z.object({
    headSha: z.string().regex(/^[0-9a-f]{40}$/i),
    status: z.enum(['in-progress', 'success', 'failure', 'neutral', 'cancelled']),
    title: z.string(),
    summary: z.string(),
  }),
  execute: async (input, { requestContext }) => {
    const reviewed = await factory.reviewedChangeRequest(requestContext!);
    if (!reviewed) throw new Error('Only a Review run can publish a test check.');
    return reviewed.publishCommitCheck({ ...input, name: 'Review / tests' });
  },
});

const factory: MastraFactory = new MastraFactory({
  // ...
  tools: async ({ requestContext }) => ({
    ...(process.env.MASTRA_PROJECT_ID
      ? await platformConnectTools(process.env.MASTRA_PROJECT_ID)({ requestContext })
      : {}),
    publish_test_check: publishTestCheck,
  }),
});
```

### Voice input

The composer mic first asks `POST /web/voice/live-session`. When the chosen model has a realtime model (Mistral Voxtral), the server mints a short-lived Mistral `rt_` token with the selected key and the browser streams 16 kHz PCM to Mistral's realtime socket, so words appear in the draft while you speak. Every other provider answers `{ mode: 'batch' }`, and so does Mistral when it won't mint a token for a key that can still transcribe (for example one without the `create_client_session` permission): the browser records a clip and posts it to `POST /web/voice/transcribe`, where the server transcribes it with a provider from the Mastra Code speech-to-text registry (`@mastra/code-sdk/voice/stt-registry`). A rejected or out-of-credit Mistral key answers 502 before anything is recorded; other providers report a bad key only when the clip is transcribed. API keys never reach the browser. Each member can start 20 live sessions or transcriptions a minute on each server process (the counters are in memory); past that both routes answer 429 `voice_rate_limited` with `Retry-After`, before anything is recorded. Only a minted live session or a transcription counts, so when Mistral won't mint a token and the browser records a clip instead, that dictation counts once.

Voice input resolves its model and key the way an interactive chat in the same Factory does:

- `factory` model scope: the Factory's voice model with organization keys. Only organization admins change the model.
- `user` or `hybrid` model scope: each member's own voice model with personal keys. Organization keys are never used.

Either side starts on auto, the first registry provider with a key. OAuth subscriptions are never used. With sign-in enabled, keys come only from stored credentials; in local mode the provider env var applies before a stored key. `GET`/`PUT /web/voice/settings` back **Settings → Models → Voice input**.

Voice clips recorded in Slack and sent to a Factory session (a mention, a DM, or a thread the bot is in) are transcribed the same way under the thread's Factory, with the sender as the member, before the agent sees the message. A thread with no Factory session uses the sender's own voice model and key. The transcript replaces the clip. A clip that can't be transcribed is dropped from the message and the sender gets a card only they can see, with the reason and, for a missing, rejected or out-of-credit key, an **Open voice settings** button; when nothing but mentions is left in the message, the agent doesn't run. Uploaded audio files stay attachments.

### MCP server (Claude, ChatGPT and other MCP clients)

A Factory with an auth provider and an OAuth authorization server serves an MCP endpoint over Streamable HTTP:

```
https://<your-factory>/api/mcp
```

It takes the place of Mastra's [built-in MCP server](https://mastra.ai/docs/server/mcp), which a Factory doesn't serve while this endpoint is on. The endpoint used to live at `https://<your-factory>/mcp`; that URL now answers `308` and redirects here, and tokens issued for it are still accepted, so clients connected before the move keep working.

The endpoint serves the organization's Factory project. An organization that created more than one (deprecated, see [One project per Factory](#one-project-per-factory)) gets its first. The Factory UI does not show this URL yet.

It exposes the Factory tools a signed-in web session has (list, inspect, create, update and transition work items, start and signal sessions, decisions, approvals), plus `search` and `fetch` over work items for ChatGPT. Each tool carries MCP annotations (read-only, destructive, idempotent) so clients can ask before changes.

It also offers the Factory's HTTP API as tools, one per route of its API contract: `factory_board_catalog` for `GET /web/factory/projects/:id/boards`, `factory_intake_route_create` for `POST /web/factory/projects/:id/intake-routes`, and so on for boards, intake routes and order, the project and its environment, sandbox variables, decisions, the run queue, attention items, skills, the tools sessions get (`factory_tool_catalog`, which lists the tool ids a board phase can grant), the models and providers you can run (`factory_model_list`, `factory_provider_list`, which give the model ids a default model or model pack takes), your own default model and model packs (`factory_default_model_get`, `factory_default_model_update`, `factory_model_packs_update`), memory settings (`factory_memory_settings_get`, `factory_memory_model_update`, `factory_memory_thresholds_update`, `factory_memory_attachments_update`: your own, or the Factory's shared ones when `factoryId` names the project from `factory_project_get`, which only admins change), intake settings (`factory_intake_source_list`, `factory_intake_config_get`, `factory_intake_config_update`, `factory_intake_binding_list`, `factory_intake_binding_set`, `factory_intake_binding_delete`, `factory_intake_item_list`: which sources sync and which Factory project each feeds, which only admins change), and sessions (`factory_session_list`, `factory_session_title_update`, `factory_session_delete` and the rest of what a person can do with a session in the UI, except taking one over). The project the endpoint serves fills in the route's project, in its path or its `projectId` query; other path parameters are the tool's own inputs, next to the route's `query` and `body`. A tool runs the same handler the route runs, in process as the caller, after the same access check a signed-in request gets, so it answers what the route answers and refuses what the route refuses; nothing about the caller travels on a request. A caller is offered only the tools their access allows: viewers get lookups, and tools that change settings only admins may change, such as boards, intake routes and skills, are left out for everyone else. A tool's `readOnlyHint` says whether it changes anything and its `destructiveHint` whether it removes or overwrites something, so marking attention read is a change even though viewers may do it. Listing, creating and deleting projects aren't offered, nor routes a tool above already covers.

Callers must sign in. Requests without a valid bearer token get `401` with a `WWW-Authenticate` header pointing to the RFC 9728 metadata at `/.well-known/oauth-protected-resource/api/mcp`. Its `resource` is the endpoint URL, and clients ask the authorization server for a token bound to it.

Over OAuth, the Factory accepts only JWT access tokens issued for this endpoint: signed by a listed authorization server (keys from the `jwks_uri` in its `/.well-known/oauth-authorization-server` metadata, or its `/.well-known/openid-configuration` when it has none) with `aud` set to `https://<your-factory>/api/mcp` (or the old `https://<your-factory>/mcp`). The user and organization come from the token's `sub` and `org_id`. With self-managed WorkOS auth, the Factory also looks the user up in WorkOS on every request: someone removed from the organization is refused at once, even with an unexpired token, and audit entries carry their name. With Platform auth pinned to an organization, the Factory reads the user's role from the organization's Platform member list, at most a minute old, since AuthKit's tokens don't carry it: callers act with the role they have in the Factory UI, a demotion or removal counts within a minute, and audit entries carry their name. That lookup uses `MASTRA_PLATFORM_ACCESS_TOKEN` or `MASTRA_PLATFORM_SECRET_KEY`; without either, MCP sign-ins get `403 { "error": "forbidden" }`, and so do all sign-ins to a Platform-auth Factory that isn't pinned to an organization. If the member list can't be fetched, the request fails with a server error rather than asking the user to sign in again. Over OAuth, a Platform login token, a token issued for another Factory, or one issued for Platform's own MCP server is refused, and the Factory's other routes refuse tokens issued for this endpoint. With WorkOS or Platform auth they also refuse any token issued for another resource (one with an `aud` claim), since those providers don't check the audience themselves (also when they're wrapped in `CompositeAuth`). With Platform auth pinned to an organization, the endpoint refuses tokens for any other organization, like the rest of the Factory. The authorization server must have Resource Indicators (RFC 8707) enabled with the endpoint registered as a resource. Without them it issues tokens with no audience, which the endpoint refuses. An authorization server that doesn't know the endpoint as a resource may refuse to sign in at all: AuthKit answers `invalid_target`. A `http://localhost` Factory can't be registered there, so for local development use your own authorization server, or a public HTTPS tunnel: set `publicUrl` to the tunnel origin and register `https://<tunnel-origin>/api/mcp` as the resource, so the audience the endpoint expects matches the tokens it gets. When the Factory has a linked repository, each user gets one private connector session per Factory that the session tools act from.

Clients that can't sign in with OAuth can send any token the rest of the Factory accepts in a static header instead, such as a Platform API key or a Platform login token. The call runs as that token's user, with the same organization checks. Only the header counts: browser session cookies are ignored. Tokens issued for this endpoint, or for any other resource where the Factory's other routes refuse them, are refused here too:

```sh
claude mcp add --transport http factory https://<your-factory>/api/mcp \
  --header "Authorization: Bearer $MASTRA_API_KEY"
```

#### Access levels

Every caller gets one of three levels, in the web UI and over this endpoint alike:

- **Read**: look at the Factory.
- **Write**: also work in it: start sessions, move cards, answer approvals, and change their own settings (their default model, model packs, memory settings, personal keys).
- **Admin**: also change the Factory's settings: the project, its environment, sandbox variables and source control, intake routes, boards, the Factory's memory settings, intake settings (which sources are synced and which project each feeds), organization-wide model keys and integration settings. Anyone else gets `403 { "error": "organization_admin_required" }` for these.

**People** get the level of their role in the organization they act in: `viewer` reads, `admin` and `owner` administer, and any other role writes. Someone without an organization works in a personal one they own; a sign-in whose memberships couldn't be listed isn't taken for that owner. With WorkOS, that personal organization is one WorkOS makes on their first sign-in, tagged with their user id. WorkOS makes them a plain member of it, but the Factory lets them administer it: a member of an organization marked as their personal one administers it, while a viewer there still only reads. Platform and WorkOS sign-ins report roles, so when one can't say a caller's role in the organization they act in (a Platform user switching organizations with `X-Mastra-Organization-Id`, a pinned Factory whose role lookup failed, or a WorkOS membership lookup that failed), the caller is refused with `403 { "error": "forbidden" }` rather than given a guess. A custom provider that reports no roles gives everyone write, and decides who's an admin. When you sign in to this endpoint with OAuth, it acts as you.

**Platform API keys** without a scope get a member's access: they read and write, but can't change the Factory's settings. A scoped key gets what its scope grants for the Factory: `factory:read` reads, `factory:write` writes, and `factory:manage` also changes the Factory's settings. The broadest grant wins, and wildcards count: `*` and `factory:*` grant `factory:manage`. Only an organization admin holds `factory:manage`, so only an admin can make a key with it. A key gets exactly what its scope grants, whatever role it reports. A scoped key whose scope grants none of them (`org:read` and `org:write` included) is refused with `403 { "error": "forbidden" }`, `GET /auth/me` included.

A reader can make `GET` requests, mark their own attention items read, archived or restored, mark them all read, dry-run intake, and send the web UI's activity telemetry. A person who reads can open a session to watch it: a running one on the thread it's on, or a stopped one on its own stored thread (the one sharing its id). Naming another thread would move the session there for everyone on it, and opening can start a session or a thread, so a reader can't do either. A `factory:read` key can't open one at all; it watches through the session's `GET` routes. Readers can't connect GitHub or Linear. Anything else answers `403 { "error": "read_only" }`. Over this endpoint they get only the read-only tools, such as `factory_list_work_items`, `factory_inspect_work_item`, `factory_list_attention`, `search`, `fetch`, and the intake reads (`factory_intake_config_get`, `factory_intake_binding_list`, `factory_intake_source_list`, `factory_intake_item_list`). With the Factory's MCP endpoint off, they can't use Mastra's built-in MCP server at `/api/mcp`. `GET /auth/me` reports `user.access` as `read`, `write` or `admin`.

To connect a client:

- **Claude** (claude.ai and Claude Desktop): open **Settings → Connectors → Add custom connector**, paste the endpoint URL, then sign in when asked. Claude connects from Anthropic's servers, so the Factory must be reachable over public HTTPS.
- **ChatGPT**: open **Plugins**, select **+ → Add custom MCP server**, paste the endpoint URL, and choose OAuth. ChatGPT also connects from its own servers and speaks MCP `2026-07-28`.

The endpoint speaks MCP `2026-07-28` (clients open with `server/discover`). Clients that still open with a 2025-era `initialize` request, such as VS Code and Cursor, are served too, statelessly: they sign in the same way and get the same tools, but no session id, no `GET` event stream and no activity events. CORS allows the `Mcp-Protocol-Version`, `Mcp-Method` and `Mcp-Name` request headers and exposes `WWW-Authenticate`, so browser-based clients can connect too, from any origin the server's CORS settings accept.

Factories on Mastra Platform auth advertise Platform's AuthKit (`https://auth-kit.mastra.ai`) automatically. Register `https://<your-factory>/api/mcp` as a Resource Indicator there. With other auth providers, set the authorization server the metadata advertises, or the endpoint isn't served:

```ts
new MastraFactory({
  // ...
  mcp: { authorizationServers: ['https://your-tenant.authkit.app'] },
});
```

or set `MASTRA_FACTORY_MCP_AUTHORIZATION_SERVER`. Pass `mcp: false` to turn the endpoint off.

#### Activity events (experimental)

The endpoint serves one MCP event type (SEP-3415, experimental in `@mastra/mcp`), `factory.activity`, so clients can notice changes without re-reading work items. It is poll-only: call `events/poll`; `events/stream` and webhooks aren't offered.

Claude and ChatGPT don't consume these events yet: Claude connectors have no events support, and ChatGPT only uses webhook delivery. Today they're for clients that call `events/poll` themselves.

```json
{
  "method": "events/poll",
  "params": { "name": "factory.activity", "arguments": { "workItemId": "<id>" }, "cursor": null }
}
```

- `arguments` are optional: `workItemId` narrows to one work item, `actions` to specific audit actions (for example `factory.work_item.updated`).
- A `null` or missing cursor starts from now and returns no events. Pass back the returned `cursor` on each poll. Any other cursor the Factory can't read, including `""`, restarts from now and marks the result `truncated`.
- An event is delivered once it is 5 seconds old, so events written while a poll runs aren't skipped.
- With `maxAgeMs`, older events are skipped and the result is marked `truncated`.
- Each event's `eventId` is its audit row id, and the payload has `action`, `occurredAt`, `actor`, a one-line `summary`, and `workItemId` and `sessionId` when the event is about a work item or session.
- Work item and session activity is served: item changes, runs, approvals, signals, and agents' commits, pushes and pull requests. Sessions follow the same rule as everywhere else in the Factory: you see your own sessions and shared ones, never another member's private session. Work item activity always shows up: when it happened in a session you can't see, the event says `privateSession: true` and the summary ends with "(in a private session)", but it doesn't say which session. Activity on such a session alone is left out.

### Development

Run focused package checks from the repository root:

```bash
pnpm --filter ./mastracode/factory test
pnpm --filter ./mastracode/factory check
pnpm --filter ./mastracode/factory lint
pnpm --filter ./mastracode/factory build:lib
pnpm --filter ./mastracode/factory smoke:dist
```

The full `test` suite takes several minutes. For quick verification, run only the colocated test files for the code you changed:

```bash
pnpm --filter ./mastracode/factory exec vitest run <test-files> --reporter=dot --bail 1
```

Broad runs, like the full suite, whole `src/integrations` or `src/rules` directories, `vitest related`, or `vitest run --changed`, can fan out to most of the suite because many modules are shared. Run them in the background or leave them to CI.

Tests are colocated with source as `*.test.ts`. Use `smoke:dist` after building to verify that the published entry point can be imported successfully.

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/mastracode/factory/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
