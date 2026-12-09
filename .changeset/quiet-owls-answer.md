---
'@mastra/core': patch
---

Fixed channel runs (for example Slack) that lost their answer or posted the same reply several times.

`reply_in_thread` now takes an optional `final` flag. The model sets it on the message that ends its turn: the answer, the outcome, or a question it needs answered. Once a final reply posts, the run ends and the model is not called again, on every execution engine. Before, a model that had posted its answer could keep calling the tool and post the same greeting three to six times, or add a "Posted to the thread." note.

A reply without `final` is a note, such as "Posting a short explanation…". If the run then ends with its answer as plain text, that text is now posted to the thread. Before, any reply counted as the answer, so the explanation was dropped. Closing text that repeats a reply already in the thread is still not posted twice.

A run that did not start in the thread, such as a web prompt on a linked thread, keeps going after a final reply so it can still answer where it came from.
