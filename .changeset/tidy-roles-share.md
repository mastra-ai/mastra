---
'@mastra/factory': patch
---

Fixed a board tool rule firing twice for one tool call when two roles' sessions share a thread. A card's binding for a role whose phase it has left could read another role's tool result from the shared thread and move the card a second time under the wrong role. Tool rules now run only from the binding of the role whose phase is working the card.
