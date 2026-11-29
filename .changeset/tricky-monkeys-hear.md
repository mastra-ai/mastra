---
'@mastra/core': patch
---

Fixed thread subscribers that reopen after a run failed learning only that it failed, not why. With `withRunStatus`, the error the run ended with now comes right before its `failed` outcome, as the live stream sent it, even once the run's unsaved output has been trimmed, so an app that lost its connection meanwhile (for example a phone switching networks) can show why the reply failed. The run's other unsaved output still does not replay, and a subscriber that already received the error does not get it twice.
