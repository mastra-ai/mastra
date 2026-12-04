---
'@mastra/core': patch
---

Fixed clients that follow a thread with `subscribeToThread()` losing an evented agent run when the process that started it stops. Before, only that process wrote the run to the thread stream, so a deploy or crash left followers with `Thread run … lost its lease before publishing a terminal event` and nothing more, while the run went on in other processes.

Now every process that executes a step of an evented run writes that step's output to the thread stream, and the process that ends the run writes its end. With a workflows store that has workflow step guards and run fencing (`@mastra/pg`, `@mastra/libsql`), followers receive the rest of the run and its end whichever process is still up; with step guards but no run fencing the process that started the run still holds its claim, and the run stops with it. This applies to evented agents whose thread stream is on the `Mastra` PubSub backend, when that backend reaches other processes; an agent with a `pubsub` of its own stays as before.

Followers see the same parts as the caller, except that parts carry no `index`, a `step-finish` carries no response messages and isn't run through output processors, `finish` also says why the loop stopped, and a resume handled where the thread's messages can't be read sends no `tool-call-resumed`.

The process that started the run still writes it itself when the call passed its own `outputProcessors` (or the resumed run was started with them), and for agents that aren't evented. A resume that passes its own `outputProcessors` and opens a new thread stream is written by the resuming process, so followers depend on that process; a resume that continues the stream the run is parked in keeps how that stream is written. Options only the caller holds, such as `experimentalTransform`, apply to the caller's own stream; followers in other processes of a run its workers write receive the parts without them.

Also fixed in the same setup: a follow-up message queued behind a run no longer fails that run by starting before its workers released the thread; a run whose dispatch fails now reports the error to its caller and followers, and a dispatch whose publish was rejected after the PubSub backend took it is run by the worker that got it instead of ending failed while that worker writes to the thread; shutting down a process that resumed or recovered a run no longer stops the run.
