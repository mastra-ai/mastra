---
'@mastra/core': patch
---

Fixed aborting a run leaving a background process behind. A command such as `sleep 30 & echo started` can leave a child running after its shell finishes, and the sandbox keeps tracking it, but the abort signal passed when the process was spawned stopped reaching it once the command's `wait()` returned. That signal now stays connected until the process really exits, so aborting the run kills whatever the command left running. A signal passed to `wait()` itself still only interrupts that wait.
