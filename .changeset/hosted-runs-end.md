---
'@mastra/factory': patch
---

Fixed cards that stayed in progress when a phase agent ran on a host, outside Factory's own sessions, and stopped without saying how the phase ended. The phase now runs once more, and if that run also says nothing the card asks for attention. Runs in Factory's own sessions already worked this way.

A host has nothing to change: it keeps reporting the end of a run with `dispatcher.hostedRunEnded`.

The message an agent gets when its phase is run again no longer says that its worker stopped, which was often untrue.
