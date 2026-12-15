---
'@mastra/platform': minor
---

Lease SSH access to a sandbox: `project.sandboxes.createSshLease(sandboxId, { publicKey })` authorizes one OpenSSH public key for the sandbox's SSH user and returns the lease to connect through — a WebSocket tunnel (`url` plus handshake `headers`, a credential to keep out of logs), the `user` to SSH as, and `expiresAt` to re-lease by. Providers without SSH answer `ssh_unsupported`; sandboxes created from an image without it answer `ssh_unavailable`.

Delete a managed agent by id without reading it first: `project.deleteAgent(agentId)`.

Read the signals an agent's threads carry: `agent.listOpenRequests(threadId, { resourceId })` returns the requests the thread leaves open — what the agent owes an answer to — and the ones due an answer now; `agent.listSignalActivity(threadId, { resourceId })` returns the thread's signal events oldest first (signals received and sent, with the request each opened, answered, or passed on, and run-end reply markers). The parsers, `signalRequestsIn` and `signalActivityIn`, are exported for callers that already hold the messages.
