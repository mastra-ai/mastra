---
'mastra': patch
'@mastra/core': patch
'@mastra/deployer': patch
---

Fixed `mastra worker` processes not shutting down cleanly on `SIGINT` or `SIGTERM`. A stopping worker now runs `mastra.shutdown()` before it exits. It waits for runs in progress, hands back the agent threads it holds, stops sandboxes, sends pending observability data, and closes storage.

- Workers now follow `server.drainTimeout`, `server.drain`, and `server.handleShutdownSignals`, the same as the server. An invalid `drainTimeout` stops a worker from starting. With `handleShutdownSignals: false`, your own signal handler must also shut down worker processes.
- Shutdown is limited to `server.drainTimeout` (5 seconds by default) plus 6.5 seconds for cleanup. If a custom worker needs longer to stop, raise `server.drainTimeout` and your platform's termination grace period.
- A second signal ends the worker immediately with exit code 1.
- With the built-in signal handler, `/health` returns `503` until the worker exits.
- A worker that is still in `init()` when `mastra.shutdown()` begins is no longer started.
- On Windows, Ctrl-C no longer kills the process behind `mastra start`, `mastra worker start`, or `mastra worker dev` before it can shut down.
