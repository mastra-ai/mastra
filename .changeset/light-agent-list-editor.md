---
'@mastra/editor': minor
---

Added `editor.agent.listSummaries()`: the stored agents a list reports, resolved in one pass. Every stored row is reported whatever its status, each one read without building the agent and resolved with its latest version, and the skills the list uses and the prompt blocks its instructions reference are read once for the whole list rather than once per agent or per reference.
