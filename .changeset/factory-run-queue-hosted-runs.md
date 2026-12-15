---
'@mastra/factory': patch
---

The Factory board's run queue now counts runs a host such as Mastra Platform runs on its own runtime. Before, such a project read `running: 0` and listed no runs while its phase agents worked, so the board showed nothing. `running`, `claimed`, `queuedCount` and `queued` now include these runs, counted from storage, so every server answers the same. A run whose card moved on stops counting. The board refreshes as such a run starts and ends. `claimed` now lists at most 50 runs, like `queued`; `running` still counts them all.
