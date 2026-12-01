---
'@mastra/core': patch
---

Fixed channel replies going missing when the model answers in plain text instead of calling `reply_in_thread`. With `replyMode: 'tool'`, a run that finishes without calling the reply tool now posts its final answer (the text after its last tool call) to the thread. Runs that already replied, end empty, error, or wait on an approval post nothing extra.
