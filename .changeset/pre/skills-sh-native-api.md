---
'@mastra/server': patch
---

Fixed searching, previewing and installing skills.sh skills in Studio, which failed because the API host behind them went offline. These routes now call skills.sh directly. If skills.sh times out they return a 504, and if it can't be reached they return a 502, instead of a 500.

skills.sh leaves binary files out of its downloads, so skills that include them, such as fonts or PDFs, now install without those files.
