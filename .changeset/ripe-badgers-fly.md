---
'@mastra/pg': patch
---

Fixed experiment results losing number and boolean values. An input, output or ground truth such as `144` came back as `{}`, and an output of `0` or `false` came back as `null`. They now come back as stored.
