---
"@mastra/temporal": patch
---

Fixed `run.start()` and `run.resume()` never returning on a Temporal workflow when a step in `.parallel()` suspends and a step next to it finishes or resumes. The run now reports `suspended` when a step waits for its resume and no step next to it still runs, and its result lists every suspended step.
