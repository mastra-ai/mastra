---
'@mastra/factory': minor
---

Added authenticated GitLab branch repair to Factory sessions. Agents can fetch both sides of a merge request, resolve conflicts locally, and publish with an exact lease. Interactive rewrites require one-time approval. To authorize a worker, add `source_control_rewrite_branch` to the building phase’s `tools` list.
