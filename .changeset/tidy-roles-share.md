---
'@mastra/factory': patch
---

Fixed a board tool rule firing twice for one tool call when two roles' sessions share a thread. A card's binding for a role whose phase it had left could read another role's tool result from the shared thread and move the card a second time under the wrong role. A tool result made while a working phase held the card now goes to the binding of that phase's role, even after the card moves on; one made in a resting or terminal phase is acted on once, by whichever binding reads it first. On Postgres, evaluating a tool rule now locks the card row through its revision check, so two evaluations at once can't both pass it.
