---
'@mastra/valkey-streams': patch
---

Fixed `unsubscribe()` waiting on a `subscribe()` that was still setting up. It now returns at once and cancels the pending subscribe: setup that has not opened a reader yet stops without connecting one, setup that finishes later tears down what it built, and a late setup error no longer reaches the caller.
