---
'@mastra/factory': patch
---

Factory agents can now move a card to another board. The move-card tool takes an optional `board` (id or displayed name), and the card moves there the same way dragging it across boards does, keeping its number and history. Before, agents could only re-file a copy on the other board and cancel the original. Only a person's turn can move a card across boards, and finished cards stay where they are.
