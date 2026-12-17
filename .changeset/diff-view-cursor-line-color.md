---
'@mastra/playground-ui': patch
---

Fixed missing red and green highlights in the dataset item version diff. The line that holds the text cursor, the first line by default, lost its highlight, so a one-line value showed no change at all.
