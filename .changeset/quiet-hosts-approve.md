---
'@mastra/core': patch
---

Fixed tool approval for agent controller sessions that run across several servers.

- A tool step that a worker on another server runs now follows the session's saved approval settings, including "Always allow" choices, so tools the session allows run without stopping for an approval.
- A server that already has a session loaded now picks up changes made on another server when the next turn starts or a run resumes: Auto-approve, saved tool permissions, and "Always allow" choices granted or revoked.
