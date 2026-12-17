# @mastra/workstation

Mastra Workstation: a full-screen terminal workspace for Mastra Platform projects, rendered with pi-tui and styled like Mastra Code. Launch it with `mastra workstation`. All remote operations use `@mastra/platform`; the UI has no direct HTTP client. Billing is excluded.

## Run it

From this repository's root, in an interactive terminal, sign in once and start the Workstation from source:

```sh
npx mastra auth login
pnpm workstation
```

`pnpm workstation` runs `mastra workstation` from the CLI's source with your saved login, so no build is needed. CLI options pass through, for example `pnpm workstation --project <project-id>`. `MASTRA_PLATFORM_ACCESS_TOKEN` (with `MASTRA_RESOURCE_ID` and `MASTRA_ORG_ID`) overrides the saved login, and `MASTRA_PLATFORM_API_URL` points it at a local Platform API. To read traces, set `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS`; see the CLI reference. A project token alone cannot subscribe to live threads. Authorization remains server-side. When the saved login's session expires, the Workstation refreshes it and sends the refused request again, so you stay signed in. If the refresh is refused too, run **Sign in…** from Ctrl+K: it opens the browser (or shows the address to open, with a field for pasting the address the browser ends up on) and keeps your drafts, open threads and editor. Signing in as someone else reloads your projects. An environment token can't be renewed from inside the Workstation.

To try it without an account, `pnpm --filter @mastra/workstation dev:demo` starts a loopback HTTP server with real Mastra agents, in-memory storage, background execution, and thread subscriptions. Project discovery, model responses and the Workstation section's Gateway are fixtures. It opens on **Local project**'s Workstation section, with **Second project** a Ctrl+P search away; open **Agents** and select **Support** to chat or **Publisher** to exercise tool approvals. Demo data disappears on exit; exiting also shuts down its local server.

## Layout

The rail on the left names the signed-in organization at the top, then the open project, then its sections, grouped as the Platform does: **Workstation**, **Agents** and **Fleet** first, then **Observability** (Traces), **Evaluation** (Datasets) and **Infrastructure** (Deploys, Memory, Knowledge, Connect, File systems, Sandboxes, Browsers, Databases, Environments). The Workstation opens on the project named by `projectId` (`--project` or `MASTRA_PROJECT_ID` with the CLI), otherwise on the first listed project, and shows that project's Workstation section first. A header shows the project and the current scope, and a footer lists the keys that work in the focused pane. Open any section without first choosing an agent.

The mouse works everywhere: click a section in the rail to open it, click the project to search for another, click a row to select it and click it again to open it, click a category tab to switch to it, and scroll with the wheel to move a selection or a detail pane.

Ctrl+P (or a click on the project in the rail) searches every project you can open: type to filter, then ↑/↓ and Enter switch project; **New project…** is at the end of the list. Each project you open keeps its place: its section, open agent, thread, drafts and unsaved configuration are as you left them when you switch back. A project that isn't shown doesn't poll or refresh, and every read stays scoped to one project. Ctrl+R also reloads the project list; if it fails, the rail says so and search keeps the last list.

Click the organization at the top of the rail (or run **Switch organization…** from Ctrl+K's Go to) to list the organizations your login belongs to and switch; projects reload for the one you choose, unsaved drafts ask before being discarded, and the CLI remembers the choice for the next launch. **New project…** in project search (also in Go to) opens a dialog that asks for a name and an optional region and creates the project with your credentials, then opens it; Escape cancels without creating anything, and a failed creation keeps what you typed and shows the error in the dialog. These dialogs are the only places the Workstation asks for typed data: Tab and ↑/↓ move between fields and buttons, Enter confirms, Escape cancels, and clicking works too.

The scope is **Project-wide** until you pick an environment with Ctrl+K. Each section states what the environment does: managed agents are project-wide, so an environment doesn't filter them.

## Workstation section

The Workstation section is the default view: an assistant that answers in plain language, so nothing in the Workstation needs a command. Ask "which agents do we have?", "show me yesterday's failed traces" or "set the Support agent's description to …" and it reads the project — agents and their configuration, traces, infrastructure, memory, knowledge search, datasets — through the same SDK handles as the screens, with the same pagination, bounds and redaction. Every change it proposes shows an `Allow?` card naming exactly what would change; `y` makes the change and `n` declines it, which is reported to the model and never retried. Escape stops a running answer; your typed draft survives switching sections.

The agent is called Operator. Its empty thread greets you by the name in your saved login (`userName` in `launchWorkstation()`) and names the organization and project it works in; while it runs, the working row names the tool in flight, or says it is awaiting approval. Operator takes coding tasks: "fix the failing test in https://github.com/acme/api" asks to start a run, then runs headless Mastra Code in the project's coding sandbox. The sandbox is created once per project, in a non-production environment when the project has one, and reused; with `assistant.coding.sandboxStore` (the `mastra workstation` launcher keeps it in `~/.mastra`), later launches reconnect to it, and one that's gone is replaced; Mastra Code is installed into it on first use, and the repository is cloned on the first run and fetched after that. The run streams into the thread as text and tool rows. Reads run freely; each edit, command and MCP call waits on its own `Allow?` card, which queues behind any other pending approval and is answered oldest first. Say "without asking" to let a run proceed on its own; that choice is named in the start approval. The Mastra Code install inside the sandbox enforces approvals, so they review each step. The isolation boundary is the sandbox and the credentials it receives. An earlier autonomous run, or a command you approved, can change that install or the sandbox's other tools (Neovim included) for later runs. Escape stops the run and everything it started; a stop that can't be confirmed says so and leaves the run in view, so you can try again (at quit, it's printed once the terminal is back). A later session finds a run left behind in the sandbox and won't start another beside it until you ask Operator to stop it. A run the Workstation briefly can't reach keeps running and catches up once the sandbox answers. Operator can report a finished run's outcome and stop an active one; one run is active at a time.

The run gets the Gateway key only as environment on the command that starts it: it isn't written to the sandbox, put on a command line, or shown in the thread, and it is scrubbed from the run's output before that output is parsed. Repositories are cloned over HTTPS without credentials, so a private repository is reported as unauthorized; an unreachable or non-HTTPS repository is reported as such too, and none of these start a run. A Mastra Code release without per-tool approvals (`--approvals-file`) can only run with explicit autonomy, and Operator says so instead of starting.

### Editor

Ctrl+E in the Workstation section replaces the thread with Neovim running in the coding sandbox, in the latest run's checkout (or the sandbox home before any run); Ctrl+\\ or a click on the footer label brings the thread back. Neovim keeps running between toggles, and the thread, its draft and any pending approval stay as they were. While Neovim has focus every key goes to it, Kitty-protocol and modifyOtherKeys input translated to the bytes a terminal program expects, except Ctrl+\\ and Ctrl+Q; mouse clicks and the wheel reach it when it asks for them, and it gets the pane's size on every resize. The status row names the sandbox and directory, counts unsaved buffers, and carries the **Follow** toggle.

With Follow on (the default), each file a coding run writes opens in Neovim as the edit lands, and the label reads **Follow on ↳** until your next keystroke in Neovim, read through Neovim's `--listen` socket over sandbox exec. An edit to another file while your buffer has unsaved changes, or while you're typing, leaves Neovim where it is and says so in the status row. Ctrl+D (from the thread) opens every file the latest run changed, up to 20, each in its own tab as a side-by-side diff against `HEAD`, including new files. Unsaved Neovim buffers count as unsaved input, so quitting or switching organization asks first.

The editor reaches the sandbox over SSH through the Platform's lease: the Workstation keeps one ed25519 key in `assistant.coding.editor.sshDir` (the `mastra workstation` launcher uses `~/.mastra/workstation-ssh`; the default is a per-user temporary directory), sends only its public half, and lets only `ssh` read the private key, which stays mode 0600 on disk and is never logged or sent anywhere. The lease is a WebSocket tunnel, bridged to `ssh` on a loopback port that accepts one connection; an expired or refused lease is renewed once. Host keys go to a known-hosts file next to the key, under a per-sandbox alias, so `~/.ssh/known_hosts` is untouched. If the sandbox has no Neovim, Neovim v0.13.0 is downloaded into it on first open and installed only if the archive matches its pinned SHA-256 (`assistant.coding.editor.nvim` names another release with its digests). `assistant.coding.editor.connect` replaces the SSH transport entirely. A dropped connection says why, and Enter reconnects. Closing the Workstation ends Neovim and removes its socket. The editor needs `ssh` and `ssh-keygen` on your machine, and the prebuilt terminal binding `@lydell/node-pty` installs for your platform; without that binding the editor says so and the rest of the Workstation works as usual.

It runs on Gateway inference. Without a key it creates one for itself on the first question, through the project's Gateway: the key is labelled **Mastra Workstation**, carries a $25/month spend limit (change or revoke it on the project's Gateway page), and is kept in the `assistant.keyStore` you pass to `launchWorkstation()` — the `mastra workstation` CLI keeps one key per project under `~/.mastra`. Nothing is created just by opening the app, and if creation is refused the section explains the setup instead of retrying. To use your own key, pass `assistant: { gatewayUrl, gatewayApiKey, model }` or set `MASTRA_GATEWAY_API_KEY` (and optionally `MASTRA_GATEWAY_URL`); a configured key always wins.

## Traces

The Traces section lists the project's traces, newest first, 25 per page. Open a trace to see its spans as a tree with status, timing and errors; choose a span and use ←/→ to switch between its overview, input, output and attributes. Inputs and outputs stay hidden until you open those views, because they are application data. Credential-like fields and URL credentials are redacted, but redaction can't recognize every secret inside free text. Press `l` for a trace's logs (or, from the list, the project's logs) and `/` to filter by `status:`, `agent:`, `run:`, `thread:`, `resource:`, `trace:`, `since:` or `until:`.

Traces are read from the project's region, chosen by the SDK; an environment only filters them. Set the query service URL for each region before opening Traces:

```sh
export MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS='{"us":"https://<us-query-service>","eu":"https://<eu-query-service>"}'
```

Without an endpoint for the project's region, Traces shows a setup message and makes no query. In a thread, `/trace` opens the trace for its latest run across all environments, including managed-agent runs that have no environment. A trace that hasn't been indexed yet says so; press `r` to check again. Another run's trace is never shown in its place.

### Diagnosing failures

On a failed trace (✕), in the list or open, `f diagnose` (the key, or a click on the hint) opens the Workstation thread with a diagnosis prompt for Operator, naming the trace by id only (span names reach the model only through the diagnosis tools, redacted); Enter sends it, and any draft you had comes back once it's sent. Fleet does the same for an agent with failed runs in the last 24 hours. Operator answers from three read-only tools, so nothing asks for approval:

- `list_failing_runs` lists failed runs, for one managed agent or deploy environment and optionally within the last few hours (Fleet's diagnosis asks for the same 24 hours it counted), and with a threshold the runs a scorer rated below it.
- `inspect_failure` reads one trace and returns structured evidence. It follows failed spans down from the root to the span the failure leads to, so a deeper failure the run went on past isn't blamed for it, and lists that span first, then the other failed spans, each with its error, path from the root, input and the tool calls around it. It adds the slowest spans doing the work and their share of the run, the first five model calls' models and token usage, error and warning logs, scores, and a one-line finding.
- `compare_runs` sets a failing run against a passing one of the same agent (the latest success if you don't name one): the first step where they part, the steps only one took, and the models each used.

Operator is told to build its diagnosis only from that evidence and to say so when the evidence doesn't explain a failure. Every result is capped however large the trace (3 failing spans, 5 neighbors, 3 slowest, 5 model calls, 5 logs, 5 scores, 160 characters per span name, 2000 per text), and credential-like fields (including secret-named members of serialized JSON), URL credentials, credential headers, auth header values and credential query parameters are redacted before the model sees them.

## Infrastructure

Infrastructure monitors what the project runs on, one category at a time, in rail order: deploys, file systems, sandboxes, browser sessions, databases and environments. Memory, Knowledge and Connect are sections of their own. Each row shows its status, and the detail pane its ID, region, environment, timestamps and any error the Platform reports. Deploys, file systems, sandboxes and browser sessions belong to an environment, so they ask you to choose one with Ctrl+K; the other categories are project-wide. Environments list their variable names, never their values, and a database's connection details are never requested. Error and log text has URL credentials, tokens and credential-like fields redacted.

On a deploy, Enter shows its logs; on a browser session, its recordings. On a ready file system, Enter browses its directories a page at a time and previews the first 64 KiB of a file. Binary, empty and longer files say so; the rest of a file is never downloaded.

Each category loads when you first open it and again on `r`. A category that fails shows its error without affecting the others, and a failed refresh keeps the previous rows, marked stale. While a resource is provisioning or a deploy is in progress, its category refreshes every few seconds, only while Infrastructure is on screen. Nothing in Infrastructure creates, changes, restarts or runs anything.

## Development

Development lists the project's datasets, 20 per page. Enter opens a dataset's experiments with their status and passed and failed counts, and Enter again an experiment's results. A result's input, output, ground truth and error stay hidden until you press Enter on it, since they are application data. Experiments still running refresh every few seconds while on screen. Development only reads: it doesn't run experiments or edit datasets. Deploy history and logs are under Infrastructure › Deploys.

## Knowledge

Knowledge lists the project's Knowledge instances. Enter on a ready instance offers its pages, search, importers and activity. Pages are a tree read 25 at a time: Enter opens a page with its path, body and notes, each note showing who wrote it and the conversation it came from; → opens its child pages. `/` searches page names, descriptions, bodies and notes by word, with no model calls, and lists page and note hits with their provenance. Importers show their source, schedule and latest run; Enter opens an importer's runs, a run's changed pages a page at a time, and a page's diff, and `i` lists the pages an importer has imported. Activity lists recent changes, newest first. A running import refreshes every few seconds while on screen. Importer settings and credentials are never shown, and page text has credentials redacted. Knowledge only reads: it doesn't import, edit or delete anything.

## Memory

Memory lists the project's Memory instances, including the one managed agents keep their threads in. Enter on a ready instance lists its threads, 20 per page; `f` shows only one end user's threads. Enter opens a thread's messages, oldest first, with each message's role, time, text and metadata; reasoning is counted but not shown, and tool calls appear as `[tool: name]`. In a managed agents' thread, `o` reads observational memory: the agents that observe the thread, then an agent's current observations, generation, token counts and earlier generations. `/memory` in a conversation opens the thread it is stored in. Working memory isn't kept by Platform Memory and is shown as unavailable, not empty. Memory only reads.

## Agents and the fleet

Ctrl+N in the agent list (or **New managed agent** in Go to) opens a dialog for a name, instructions and an optional `provider/model`, creates the agent with your credentials and opens a thread with it. Escape creates nothing, a failed creation keeps what you typed, and a second Enter while one is in flight is ignored. If the Platform creates the agent but can't serve it back yet, the dialog closes and says so instead of inviting a retry that would make a second one.

Ask Operator to hand an agent work ("delegate to support: summarize the refund backlog"): after your `y`, `delegate_task` posts the task as your message in a new thread with the agent (or the thread you name), the agent starts on the Platform, and Ctrl+O opens that thread. `signal_agent` sends a note into a thread the agent already has: a run in progress gets it at once; an idle thread keeps it for the next turn unless you ask Operator to wake the agent. Both ask first.

Ctrl+T in an agent's thread lists the project's schedules for that agent, including ones other members or the agent made: name, status, cadence, next fire and end. Ctrl+N schedules a prompt on a five-field cron cadence with an optional IANA timezone and lifetime; the Platform ends a repeating schedule after 30 days unless you set up to 90. Each run starts a new conversation for whoever made the schedule, so yours appear in your thread list and in Fleet; a schedule the agent pinned to a thread runs there instead. Space pauses or resumes, `x` deletes it, Enter lists its fire history with how late each fire was and its outcome, and `t` opens the thread of yours a schedule the agent pinned to it. Every change asks first, and invalid cron or timezone errors come back in the dialog with your input kept.

**Fleet** shows up to 30 managed agents at once, and says how many the project has when there are more: status (`N failed` when it had failed runs in the last 24 hours, `slow` when its last read hasn't answered, `owes N` when it has signal requests to answer, `active` within the last 10 minutes, `idle`), model, last activity, open and due requests, and schedules, plus an Operator row while this session has coding runs. Below it, activity from your recent threads with those agents, newest first: your messages, their replies, requests between agents, schedule fires and Operator's runs. Enter or a click opens the agent, or the event's thread; Tab moves between agents and activity; `d` delegates to the selected agent through a form, and `f` has Operator diagnose a failing one. Failures come from one read of the project's newest 100 failed traces across environments; when more failed than that, counts show `100+` and `f` on an agent with none among them still asks Operator, which reads that agent's own runs; when traces can't be read, `f` says why instead of showing none. Reads are bounded (30 agents; each agent's 5 latest conversations with you and, for an agent on a schedule (or every agent, when schedules can't be listed), its newest scheduled run, with up to 5 pages of 20 threads listed to find them; 30 messages per thread; at most 4 requests open at once, across refreshes) and refresh every 15 seconds while Fleet is shown. An agent still reading when the next refresh is due shows its last read, marked `slow`, so the rest of the fleet keeps updating; later refreshes wait on that read rather than asking again, and one stuck for about a minute is cancelled and asked again. A read stuck on the agent list itself is left to finish and started over after about a minute; a request older than that window isn't counted, and an agent whose threads can't be read is marked `read failed` while the rest still show.

## Agent configuration

Ctrl+E on an agent in the Agents list, or Ctrl+E or `/config` in its thread, opens its stored configuration: name, description, instructions, model, attached project connections, skills, built-in tools and code mode, each beside the choices the Platform offers. Edits stay a draft until you review them with Ctrl+S and confirm with `y`; `n` or Escape goes back without writing, and `u` reverts a field. Only changed fields are sent, after checking that nobody changed them on the Platform since you loaded them; if someone did, the conflicting fields are named and `r` reloads the configuration while keeping your other edits. The draft is kept while you move around until you save it or leave the agent.

Instructions stored as ordered blocks are edited block by block: Enter edits a text block or a reference's prompt block ID, `[` and `]` reorder, and the resolved text the agent runs is shown read-only below them. Block kinds the workspace doesn't know are kept as stored and can't be edited. Connections and skills that no longer exist stay attached and visible until you remove them. `/rename`, `/model` and `/instructions` save through the same checks, and `/instructions` refuses to replace block instructions with plain text.

## Connections

Connections lists three kinds of owner: **Project** accounts shared by the whole project, which agents use once attached in their configuration; **Me**, the accounts you connected for yourself; and one row per agent for the accounts that agent uses as itself. Me and agent accounts need a signed-in Platform user; with a project token they show that requirement instead of accounts. Each account shows its provider, status and account name.

**+ Connect account** lists providers; Enter starts connecting and shows the sign-in link as text to open in your browser. Nothing is opened for you. The view checks the connection's status every few seconds until it is active. `c` reconnects an account that needs reauthorization, and **+ Link connection** links an organization connection to the project by its ID. `x` disconnects only after you type the account's ID; for a project account it warns that every agent and deployment loses it. Credentials are never read.

## Size

Below 100 columns the rail collapses to section initials. Below 70×18 the workspace asks you to resize; your place, selection and drafts are kept.

## Theme

The workspace uses Mastra Code's palette: a mint accent on neutral surfaces in dark mode and an accessible green on white in light mode. Pass `theme: 'light'` to `launchWorkstation()` or `Workstation` to start in light mode, and switch at any time with Ctrl+K → **Switch to light/dark theme**.

## Controls

- Type to filter agent lists; arrows and Enter select.
- Ctrl+K: go to a section, managed agent, environment, project, theme or help, or sign in again. It opens on the jump you last made from the current section, so Ctrl+K then Enter repeats it. `?` on the rail opens keyboard help.
- Ctrl+P: search projects. Ctrl+A: agents. Ctrl+N: new thread (in the agent list, a new agent; in schedules, a new schedule). Ctrl+R: refresh. Ctrl+Q: quit.
- In a message or Operator prompt, Enter sends and Shift+Enter (or Alt+Enter, or Ctrl+J) starts a new line; pasted text keeps its lines. The prompt grows to eight rows, then scrolls.
- Tab moves focus between the composer, the thread list and the rail. Escape closes details or help first, then moves focus back towards the rail. Under a dialog, the footer lists the dialog's keys.
- On the rail: arrows move through sections; Enter opens the highlighted section.
- Page Up/Page Down: scroll the thread.
- Agent picker: Ctrl+N new agent, Ctrl+E configure, Ctrl+R refresh, `/setup yes`.
- Agent thread: Ctrl+T schedules. Schedules: Ctrl+N new, Space pause/resume, `x` delete, Enter fire history, `t` your pinned thread, Escape back.
- Fleet: ↑/↓ select, Tab agents/activity, Enter or click opens, `d` delegate, `f` diagnose, Ctrl+R refresh.
- Conversation: `/help`, `/info`, `/config`, `/trace`, `/memory`, `/rename Name`, `/instructions Text`, `/model provider/model`, `/approve toolCallId`, `/decline toolCallId`, `/stop`, `/reconnect`, `/delete agentId`.
- Workstation: type and Enter to ask; `y` approves and `n` declines a proposed change, Escape declines a pending change or stops a running answer (the footer names which), Page Up/Page Down scroll. Ctrl+E opens Neovim in the coding sandbox, Ctrl+D diffs the latest run against `HEAD`, Ctrl+O opens the thread of the latest delegation.
- Editor: every key goes to Neovim except Ctrl+\\ (back to the thread) and Ctrl+Q (quit); click **Follow on** to toggle following coding runs.
- Traces: arrows and Enter open a trace or span; `/` filters, `n`/`p` page, `l` logs, `c` clears filters, `f` diagnoses a failed trace, `r` refreshes, Escape goes back.
- Infrastructure: ←/→ category, ↑/↓ select, Enter opens logs, files or recordings, `n`/`p` page, `r` refreshes, Page Up/Page Down scroll the details, Escape closes. In files, ← goes to the parent directory.
- Knowledge: ↑/↓ select, Enter opens, → child pages, `/` search, `i` imported pages, `n`/`p` page, `r` refreshes, Page Up/Page Down scroll the details, Escape goes back.
- Memory: ↑/↓ select, Enter opens, `f` filters threads by end user, `o` observational memory, `n`/`p` page, `r` refreshes, Page Up/Page Down scroll the details, Escape goes back.
- Agent configuration: ↑/↓ field, Enter edit or choose, Space toggles a choice, `u` reverts a field, Ctrl+S review, `y` save, `n` cancel, `r` reload, Escape back.
- Connections: ↑/↓ select, Enter opens, `c` reconnect, `x` disconnect, `r` refreshes, Escape goes back.
- Development: ↑/↓ select, Enter opens experiments, results or a result's data, `n`/`p` page, `r` refreshes, Escape goes back.

Only the focused pane receives typing, so shortcuts never end up in a draft. Unsent drafts are kept per thread while you move between sections. Switching projects keeps drafts. Leaving the agent or quitting with an unsent draft, in any open project, asks you to press the shortcut again; Escape keeps you where you are.

Live Platform runs continue when you switch sections, threads or exit. `/stop` explicitly cancels the known active run. The thread renders like Mastra Code's: your messages on a shaded panel, markdown replies, tool calls as compact rows with their arguments and the first lines of the result, failed tools in red, and a working row while a run is active. When a tool waits for approval, an `Allow?` card appears under it: with the prompt empty, press `y` to approve or `n` to decline (`/approve` and `/decline` also work). For a tool's full input and output, open its trace with `/trace`. The conversation loads the latest 100 messages, and supports loading more threads from the sidebar with `m`. It doesn't render attachments. It requires Node.js 22.13+.

## Verify

```sh
pnpm --filter @mastra/workstation test
pnpm --filter @mastra/workstation typecheck
pnpm --filter @mastra/workstation lint
pnpm --filter @mastra/workstation build
```

Tests drive the real app through pi-tui's renderer into a headless terminal (`@xterm/headless`), using the SDK against a real HTTP server, covering the Workstation section (the default view, a read answered through a scripted Gateway, an approved change read back from the Platform, a declined change writing nothing, creating and storing its own Gateway key with a configured key taking precedence, the setup state when key creation fails, and draft retention), infrastructure (every category, environment scope, paging, isolated and stale failures, polling only while visible, late answers after a switch, bounded file previews, redaction and terminal escapes, and no writes or credential reads), Knowledge (page tree and notes with provenance, search, importer runs, changes and diffs, paging, polling cleanup and late answers), Memory (threads and messages a page at a time, end-user filtering, hidden reasoning, following a conversation into its thread, observational memory, denied and stale reads), datasets and experiments, traces (span tree, payloads, filters, paging, logs, regional routing, denied and unconfigured reads, and following a conversation into its trace), persisted chat, section navigation and focus, mouse clicks and wheel scrolling, drafts, environment scope, resizing, navigation during background execution, recovering and approving or declining pending tools, and the Mastra Code thread rendering of messages, tool results and tool failures, live and restored from storage. The editor tests run real processes under a real PTY: the terminal pane against scripted ANSI output and a local Neovim on the alternate screen, the SSH bridge against a real `sshd` through a WebSocket fixture, and the editor view with a local Neovim standing in for the sandbox's (these skip without `nvim`).
