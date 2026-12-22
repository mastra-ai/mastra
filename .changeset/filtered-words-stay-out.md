---
'@mastra/core': patch
---

Fixed messages that an input processor removed or replaced still reaching the model on evented durable agents. This happened when the message arrived as a turn was ending and started the next turn: a moderation or redaction processor ran, and the original text was then added back to the prompt.
