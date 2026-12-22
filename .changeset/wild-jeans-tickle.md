---
'@mastra/inngest': patch
---

Fixed `resume()` on Inngest workflows in two cases that differed from core workflows. A `resume()` without a `step` now resumes the run's one suspended step, including one inside a nested workflow, instead of leaving the run suspended. A resume label that names one item of a `.foreach()` now resumes only that item instead of every suspended item.
