---
'@mastra/playground-ui': patch
---

Fixed streamed code blocks lagging behind: syntax colors now follow each new chunk as soon as the previous highlighting pass finishes, instead of waiting for a fixed 75 ms throttle.
