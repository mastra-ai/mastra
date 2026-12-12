---
'@mastra/core': patch
---

Answering a parked tool call twice at the same time, for example a person answering an approval while it is also approved automatically, no longer reports an error or brings back the answered prompt: one answer resumes the call and the other waits for it. A resume that loses its claim on the run stays quiet only when another continuation took the call; otherwise the error is reported and the prompt stays answerable.
