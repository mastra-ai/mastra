---
'@mastra/code-sdk': patch
---

Fixed a socket leak in Mastra Code's cross-process pubsub. Each run's stream, control and abort-ack topics opened a Unix socket that stayed open after the run ended, so long-lived processes piled up thousands of socket files. A run's sockets now close once the run ends and its local subscribers unsubscribe, observers of a finished run leave no socket behind, and a process that aborts another process's run no longer keeps that run's control socket open.
