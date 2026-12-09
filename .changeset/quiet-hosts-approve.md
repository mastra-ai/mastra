---
'@mastra/core': patch
---

Fixed tool approval for agent controller sessions that run across several servers.

- A tool step that a worker on another server runs now follows the session's saved approval settings, so tools the session allows run without stopping for an approval.
- A server that already has a session loaded now picks up Auto-approve and saved tool permission changes made on another server when the next turn starts or a run resumes.
