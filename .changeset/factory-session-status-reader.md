---
'@mastra/factory': minor
---

Session statuses no longer depend on the live sessions the agent controller holds in one process. Factory reads which sessions wait on someone from the runs the agent runtime stores as suspended, so the sidebar, the board's cards and the session activity agree after a restart and across instances.

Changes in the deployed Factory:

- A session waiting for an approval shows as waiting after a restart and across instances, even before anyone opens it again.
- A session shows as waiting as soon as its run reaches an approval gate, and as working again once someone answers it.
- A private session a person put on a card shows as waiting to its owner and to everyone who sees the card.
- A run that a session parked before its memory resource migration does not show the session as waiting, because no one can answer that run after the migration. Sessions created since the migration are not affected.
- A shared session that the migration left under its owner's resource shows as waiting on the runs it parks there.

`sessionActivity()` from `@mastra/factory/session/session-row-view` takes `cardSessionIds`, the ids the cards' rows go by. A caller that passes `cards` keeps working.
