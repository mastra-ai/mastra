---
'@mastra/platform': patch
---

Mastra Code in the Workstation, and the Workstation tools from `createWorkstationTools()`, can now create managed agents and send them any signal.

- `create_agent` creates a managed agent in the project (name, instructions, and optionally description, model, connections, skills, built-in tools and code mode) and returns its id.
- `signal_agent` uses the agent signals API: it sends a `user-message`, `reactive` (with a tag such as `ci-result`), `notification` or `system-reminder` signal into one of your threads with the agent or into a run by id, with attributes, `transient`, and what a running (`ifActive`) or idle (`ifIdle`) thread does with it. `ifIdle: 'wake'` replaces the old `wake: true`.
