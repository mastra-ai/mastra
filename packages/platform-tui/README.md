# @mastra/platform-tui

Mastra Workstation: a full-screen terminal workspace for Mastra Platform projects, rendered with pi-tui and styled like Mastra Code. Launch it with `mastra workstation`. All remote operations use `@mastra/platform`; the UI has no direct HTTP client. Billing is excluded.

## Try locally

From this repository's root, in an interactive terminal:

```sh
pnpm --filter @mastra/platform-tui dev:demo
```

The demo needs no credentials or paid model. It starts a loopback HTTP server with real Mastra agents, in-memory storage, background execution, and thread subscriptions. Project discovery and model responses are fixtures. Select **Local project**, then **Support** to chat or **Publisher** to exercise tool approvals. Demo data disappears on exit; exiting also shuts down its local server.

To use an actual Platform account through the CLI, run `mastra auth login`, then `mastra workstation`. For source development, provide a signed user-session token and its user ID:

```sh
export MASTRA_PLATFORM_ACCESS_TOKEN='<signed-user-session-token>'
export MASTRA_RESOURCE_ID='<signed-in-user-id>'
export MASTRA_PROJECT_ID='<project-id>'
pnpm --filter @mastra/platform-tui dev
```

Use `MASTRA_PLATFORM_API_URL` for a local Platform API. The dev launcher reads environment credentials; `mastra workstation` also supports saved CLI credentials. A project token alone cannot subscribe to live threads. Authorization remains server-side.

## Layout

After you choose a project, a header shows the project and the current scope, a rail on the left lists the workspace sections, and a footer lists the keys that work in the focused pane. The sections are Agents, Traces, Infrastructure, Knowledge, Memory, Connections and Development; open any of them without first choosing an agent. Sections that aren't built yet say so instead of showing an empty list.

The scope is **Project-wide** until you pick an environment with Ctrl+K. Each section states what the environment does: managed agents are project-wide, so an environment doesn't filter them.

## Traces

The Traces section lists the project's traces, newest first, 25 per page. Open a trace to see its spans as a tree with status, timing and errors; choose a span and use ←/→ to switch between its overview, input, output and attributes. Inputs and outputs stay hidden until you open those views, because they are application data. Credential-like fields and URL credentials are redacted, but redaction can't recognize every secret inside free text. Press `l` for a trace's logs (or, from the list, the project's logs) and `/` to filter by `status:`, `agent:`, `run:`, `thread:`, `resource:`, `trace:`, `since:` or `until:`.

Traces are read from the project's region, chosen by the SDK; an environment only filters them. Set the query service URL for each region before opening Traces:

```sh
export MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS='{"us":"https://<us-query-service>","eu":"https://<eu-query-service>"}'
```

Without an endpoint for the project's region, Traces shows a setup message and makes no query. In a conversation, `/trace` opens the trace for its latest run across all environments, including managed-agent runs that have no environment. A trace that hasn't been indexed yet says so; press `r` to check again. Another run's trace is never shown in its place.

Below 100 columns the rail collapses to section numbers. Below 70×18 the workspace asks you to resize; your place, selection and drafts are kept.

## Theme

The workspace uses Mastra Code's palette: a mint accent on neutral surfaces in dark mode and an accessible green on white in light mode. Pass `theme: 'light'` to `launchPlatformTui()` or `PlatformApp` to start in light mode, and switch at any time with Ctrl+K → **Switch to light/dark theme** or `/theme` in the project list.

## Controls

- Type to filter project and agent lists; arrows and Enter select.
- Ctrl+K: go to a section, environment, theme or help. `?` on the rail opens keyboard help.
- Ctrl+P: projects. Ctrl+A: agents. Ctrl+N: new thread. Ctrl+R: refresh. Ctrl+Q: quit.
- Tab moves focus between the composer, the thread list and the rail. Escape closes details or help first, then moves focus back towards the rail.
- On the rail: arrows or `1`–`7` choose a section; Enter or Tab focuses it.
- Page Up/Page Down: scroll the conversation.
- Agent picker: `/create Name | Instructions`, `/setup yes`, `/refresh`.
- Conversation: `/help`, `/info`, `/trace`, `/rename Name`, `/instructions Text`, `/model provider/model`, `/approve toolCallId`, `/decline toolCallId`, `/stop`, `/reconnect`, `/delete agentId`.
- Traces: arrows and Enter open a trace or span; `/` filters, `n`/`p` page, `l` logs, `c` clears filters, `r` refreshes, Escape goes back.

Only the focused pane receives typing, so shortcuts never end up in a draft. Unsent drafts are kept per thread while you move between sections. Leaving the agent, switching projects or quitting with an unsent draft asks you to press the shortcut again; Escape keeps you where you are.

Live Platform runs continue when you switch sections, threads or exit. `/stop` explicitly cancels the known active run. The conversation renders like Mastra Code's: your messages on a shaded panel, markdown replies, tool calls as compact rows with their arguments and the first lines of the result, failed tools in red, and a working row while a run is active. When a tool waits for approval, an `Allow?` card appears under it: with the prompt empty, press `y` to approve or `n` to decline (`/approve` and `/decline` also work). For a tool's full input and output, open its trace with `/trace`. The conversation loads the latest 100 messages, and supports loading more threads from the sidebar with `m`. It doesn't render attachments. It requires Node.js 22.13+.

## Verify

```sh
pnpm --filter @mastra/platform-tui test
pnpm --filter @mastra/platform-tui typecheck
pnpm --filter @mastra/platform-tui lint
pnpm --filter @mastra/platform-tui build
```

Tests drive the real app through pi-tui's renderer into a headless terminal (`@xterm/headless`), using the SDK against a real HTTP server, covering traces (span tree, payloads, filters, paging, logs, regional routing, denied and unconfigured reads, and following a conversation into its trace), persisted chat, section navigation and focus, drafts, environment scope, resizing, navigation during background execution, recovering and approving or declining pending tools, and the Mastra Code thread rendering of messages, tool results and tool failures, live and restored from storage.
