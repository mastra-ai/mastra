---
'@mastra/core': patch
---

Fixed durable and evented agents showing a tool suspension or approval request before the run was saved as suspended. Approving or answering it straight away — for example from another server — could be rejected, and if the process died in that window the run could not be resumed. Live streams, `closeOnSuspend` streams, `observe()`, and thread subscribers now see a suspension only once the run can be resumed; if saving fails, they get an error instead of the prompt. Stopping an evented run while its suspension is being saved now cancels it once saved.
