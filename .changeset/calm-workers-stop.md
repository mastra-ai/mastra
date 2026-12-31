---
'mastra': patch
'@mastra/deployer': patch
---

Fixed `mastra worker` processes not shutting down cleanly on `SIGINT` or `SIGTERM`. A stopping worker now runs `mastra.shutdown()` before it exits. It waits for runs in progress, hands back the agent threads it holds, stops sandboxes, sends pending observability data, and closes storage.

- Workers now follow `server.drainTimeout`, `server.drain`, and `server.handleShutdownSignals`, the same as the server. If you set `handleShutdownSignals: false`, your own signal handler must also stop worker processes.
- Shutdown has a time limit: `server.drainTimeout` (5 seconds by default) plus 6.5 seconds for cleanup. Make sure your platform's termination grace period is longer.
- A second signal ends the worker immediately with exit code 1.
- `/health` returns `503` with the status `stopping` until the worker exits.
- Pressing Ctrl-C on Windows no longer kills a worker started with `mastra worker start` or `mastra worker dev` before it can shut down.
