# @mastra/platform-tui

An Ink-based, full-screen workspace for Mastra Platform managed agents. All remote operations use `@mastra/platform`; the UI has no direct HTTP client. Billing is excluded.

## Try locally

From this repository's root, in an interactive terminal:

```sh
pnpm --filter @mastra/platform-tui dev:demo
```

The demo needs no credentials or paid model. It starts a loopback HTTP server with real Mastra agents, in-memory storage, background execution, and thread subscriptions. Project discovery and model responses are fixtures. Select **Local project**, then **Support** to chat or **Publisher** to exercise tool approvals. Demo data disappears on exit; exiting also shuts down its local server.

To use an actual Platform account through the CLI, run `mastra auth login`, then `mastra agents`. For source development, provide a signed user-session token and its user ID:

```sh
export MASTRA_PLATFORM_ACCESS_TOKEN='<signed-user-session-token>'
export MASTRA_RESOURCE_ID='<signed-in-user-id>'
export MASTRA_PROJECT_ID='<project-id>'
pnpm --filter @mastra/platform-tui dev
```

Use `MASTRA_PLATFORM_API_URL` for a local Platform API. The dev launcher reads environment credentials; `mastra agents` also supports saved CLI credentials. A project token alone cannot subscribe to live threads. Authorization remains server-side.

## Controls

- Type to filter project and agent lists; arrows and Enter select.
- Ctrl+P: projects. Ctrl+A: agents. Ctrl+N: new thread.
- Tab: switch thread-list/composer focus. Ctrl+R: refresh the list.
- Page Up/Page Down: scroll. Escape: close details/help. Ctrl+Q: quit.
- Agent picker: `/create Name | Instructions`, `/setup yes`, `/refresh`.
- Conversation: `/help`, `/info`, `/rename Name`, `/instructions Text`, `/model provider/model`, `/approve toolCallId`, `/decline toolCallId`, `/stop`, `/reconnect`, `/delete agentId`.

Live Platform runs continue when you switch threads or exit. `/stop` explicitly cancels the known active run. The first version shows text and tool events, loads the latest 100 messages, and supports loading more threads from the sidebar with `m`. It doesn't render attachments or expose a full trace explorer. It requires Node.js 22.13+ and a terminal of at least 70×18.

## Verify

```sh
pnpm --filter @mastra/platform-tui test
pnpm --filter @mastra/platform-tui typecheck
pnpm --filter @mastra/platform-tui lint
pnpm --filter @mastra/platform-tui build
```

Tests drive the rendered Ink app through the SDK and a real HTTP server, covering persisted chat, navigation during background execution, and recovering and approving or declining pending tools.
