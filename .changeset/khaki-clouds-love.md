---
"@mastra/temporal": patch
---

Fixed `run.start()` and `run.resume()` never returning on a Temporal workflow when a step in `.parallel()` suspends and a step next to it finishes or resumes. The run now stays `suspended` until its last suspended step resumes, and its result lists every suspended step.
