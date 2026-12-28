---
'@mastra/core': patch
---

Fixed `run.timeTravel()` restarting a `dountil` or `dowhile` loop's `iterationCount` at 1 when you recover a failed or suspended iteration. The loop now continues from that iteration's count and input, so loops that stop on `iterationCount` no longer run extra iterations. To use a different input, pass `inputData` or the previous step's `output` in `context`.

You can also set the count yourself with `metadata.iterationCount` in the step's `context`. It must be a positive integer. `timeTravel()` now throws an error for any other value, which it previously ignored.

Time travelling to a loop that already finished still replays the whole loop.
