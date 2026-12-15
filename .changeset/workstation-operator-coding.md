---
'@mastra/workstation': minor
---

Operator, the Workstation's agent, now takes coding tasks. Ask for one in plain language — optionally naming an HTTPS repository — and, once you approve, Operator runs Mastra Code in the project's coding sandbox: it creates the sandbox and installs Mastra Code on first use, clones or fetches the repository, and streams the run into the same thread. Mastra Code asks before each edit and command; the request shows up as an approval card like Operator's own, and approvals queue oldest first. Say the run may proceed on its own and it approves its own tools, inside the sandbox only. `Esc` stops a run and everything it started. The Gateway key the run uses reaches it only through the run's environment, and never shows in the thread or goes back to the model. `assistant.coding` pins the `mastracode` version a new sandbox installs.
