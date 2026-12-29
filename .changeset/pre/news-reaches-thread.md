---
'@mastra/core': patch
---

Fixed agents in channel reply mode staying silent when an update woke them with news on work people in the thread were waiting for. The guidance for runs started outside the thread told them never to post progress. They now post one short line when there is news, and still stay quiet when people already know.
