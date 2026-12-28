---
'@mastra/factory': patch
---

Fixed new Factory projects losing the self-review phase of a board supplied by your app, which could make the whole board disappear. New projects now keep the board as your app defines it.

Older projects that turned self-review off no longer end up with a board that can't load when the phase is removed. A board that is already broken this way can be repaired by saving a valid definition over its current revision.
