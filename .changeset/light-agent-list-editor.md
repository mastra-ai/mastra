---
'@mastra/editor': patch
---

Added `editor.agent.listSummaries()`: the stored agents a list reports, resolved in one pass. Each agent's stored config is read without building the agent, and the skills the list uses and the prompt blocks its instructions reference are read once for the whole list rather than once per agent or per reference.
