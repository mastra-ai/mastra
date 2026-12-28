---
'@mastra/inngest': minor
---

Inngest agents now predict the user's next message when their `suggestNextPrompt` is on, like other agents. The suggestion is written before the function ends, so it isn't lost when the process stops, and it doesn't delay `finish`.
