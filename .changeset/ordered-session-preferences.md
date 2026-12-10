---
'@mastra/core': patch
---

Fixed a session preference change, such as turning Auto-approve off, being undone when another server with a clock running ahead had saved the session's preferences on a different thread. A changed preference is now saved as newer than the copies found on the session's other threads, so the next turn and a restart keep it. A preference changed on a server and not yet saved (its save is still writing or failed) stays as set on that server, and is not replaced by a value saved elsewhere until a save of it succeeds. If the other copies can't be read, or two servers save at the same moment, ordering falls back to the saving server's clock.
