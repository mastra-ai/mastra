---
'mastra': minor
---

Added commands for building on Mastra Platform from the terminal: `mastra projects`, `mastra agents` (the Agents CLI), `mastra memory`, `mastra knowledge`, `mastra filesystems`, and `mastra sandboxes`.

```bash
mastra projects create "Support Desk"
export MASTRA_PROJECT_ID=<projectId>

mastra agents create --name Support --instructions "Answer billing questions."
mastra agents run <agentId> "Where is my invoice?" --resource user-1
mastra agents chat <agentId> --resource user-1

mastra memory create support-memory
mastra sandboxes create
mastra sandboxes exec <sandboxId> -- ls -la
mastra projects delete <projectId> --yes
```

Every option is available as a flag, so they run unattended in CI. Deleting a project, managed agent, Memory or Knowledge instance, file system, dataset, or experiment can't be undone, so it asks you to confirm unless you pass `--yes`. When it can't ask (stdin or stdout isn't a terminal, in CI, or with `--json`) it exits with an error and deletes nothing. `mastra agents chat` is an interactive conversation that also reads messages from stdin. Provisioning commands wait until the resource is ready; `memory create`, `knowledge create`, and `filesystems create` take `--no-wait` to return right away. Pass `--json` for machine-readable output (except from `agents chat`).
