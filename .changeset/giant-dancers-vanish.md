---
'@mastra/core': patch
---

Fixed the session link in Slack and other chat channels showing up under several replies. In reply mode, the link to the session is meant to follow only the first reply of a new thread, but when a run's steps ran on more than one server, each server (and each tool rebuild) could add it again. The link is now recorded on the thread, so a new thread gets it once even when replies come from different servers. This holds across servers when the memory store updates thread metadata atomically (Postgres, LibSQL). If the reply that carried the link fails to post, the next reply carries it instead.
