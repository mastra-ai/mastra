---
'@mastra/factory': minor
---

Added session tools to the Factory MCP server. An MCP client can now list a project's sessions and open one (`factory_session_list`, `factory_session_get`), rename it or have a model name it, share it or make it private, delete it, start, restart or recreate its sandbox, and answer the tool call it waits on. Each tool allows what the Factory UI allows the caller: only a session's owner renames, shares or deletes it, and the owner or an org admin manages its sandbox. Deleting a session removes it and its sandbox, and keeps its stored conversation. An approval answered over MCP is recorded in the audit log as an MCP answer, not as a click in the UI. Taking over a teammate's session stays in the UI.
