---
'@mastra/core': patch
---

Fixed messages that an input processor removed or replaced still reaching the model on evented durable agents. When a message arrived as a run was ending, a moderation or redaction processor ran, but the original text was added back to the prompt.
