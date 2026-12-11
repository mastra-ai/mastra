---
'@mastra/core': patch
---

Fixed evented workflows losing progress when a resume or time travel was delivered to two workers at once. A worker that stalled before saving could write its old copy of the run over the newer one, rolling the run back and running finished steps again. The save is now skipped when another delivery already applied the same resume or time travel. A late copy also no longer brings back a finished run whose workflow declined to keep its snapshot.
