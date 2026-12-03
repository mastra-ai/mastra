---
'@mastra/core': patch
---

Fixed clients that follow a thread with `subscribeToThread()` losing an evented agent run when the process that started it stops. Before, only that process wrote the run to the thread stream, so a deploy or crash left followers with `Thread run … lost its lease before publishing a terminal event` and nothing more, while the run went on in other processes.

Now every process that executes a step of an evented run writes that step's output to the thread stream, and the process that ends the run writes its end. Followers receive the rest of the run and its end whichever process is still up. This applies to evented agents on a PubSub backend that reaches other processes.

The process that started the run still writes it itself when the call passed its own `outputProcessors` (or the resumed run was started with them), and for agents that aren't evented. Options only the caller holds, such as `experimentalTransform`, change the caller's own stream and not what followers receive.

Also fixed in the same setup: a follow-up message queued behind a run no longer fails that run by starting before its workers released the thread; a run whose dispatch fails now reports the error to its caller and followers; shutting down a process that resumed or recovered a run no longer stops the run.
