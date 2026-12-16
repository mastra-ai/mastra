---
'@mastra/workstation': minor
---

The Workstation now manages a fleet of agents. Ctrl+N in the agent list creates a managed agent from a dialog (name, instructions, optional model) and opens a conversation with it; this replaces the `/create Name | Instructions` command. Operator delegates tasks to agents and sends notes into their threads after asking, and Ctrl+O opens the delegated thread. Ctrl+T in a conversation lists the agent's schedules: create one on a cron cadence, pause, resume, delete it, and read its fire history, each change confirmed first. Each run starts a new conversation of yours with the agent, as the Platform runs schedules. The new **Fleet** section shows every agent's status, model, last activity, the signal requests it owes and its schedules, with Operator's coding runs, above a feed of recent activity across your threads with them; Enter opens the agent or the event's thread and `d` delegates.
