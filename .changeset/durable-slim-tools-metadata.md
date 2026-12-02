---
'@mastra/core': patch
---

Durable agent runs no longer copy every tool's description and input schema into each step event. Steps rebuild tools from the agent, so the run state keeps only the tool id, name and approval/suspend flags. This roughly halves step event size for agents with many tools.
