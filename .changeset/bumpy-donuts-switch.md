---
'@mastra/core': patch
---

Fixed durable agent runs not streaming the message that started them when the run's first step executes on a different process than the one that received the message. Live subscribers (such as Factory's run watcher) now see that message on every process, so Factory no longer drops a card's second "finished" report when its run moves between processes.
