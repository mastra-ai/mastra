---
"@mastra/core": patch
---

Fixed evented workflows suspending a run again after it was resumed. When a process stopped inside a `.branch()` with one branch suspended, `restart()` ran the suspended branch again. That second run could suspend the workflow after you resumed it, so `resume()` returned `suspended` and the step's result could be lost. Its work before `suspend()` also ran twice. A restart now runs only the branches that have not finished or suspended. If every branch has already finished or suspended, it runs one of them so the workflow can continue: a finished branch if there is one, otherwise the first suspended branch, which runs again until it suspends.
