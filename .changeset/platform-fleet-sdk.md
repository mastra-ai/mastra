---
'@mastra/platform': minor
---

Lease SSH access to a sandbox: `project.sandboxes.createSshLease(sandboxId, { publicKey })` authorizes one OpenSSH public key for the sandbox's SSH user and returns the lease to connect through — a WebSocket tunnel (`url` plus handshake `headers`, a credential to keep out of logs), the `user` to SSH as, and `expiresAt` to re-lease by. Providers without SSH answer `ssh_unsupported`; sandboxes created from an image without it answer `ssh_unavailable`.
