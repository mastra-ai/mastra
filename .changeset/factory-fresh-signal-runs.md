---
'@mastra/factory': patch
'@mastra/code-sdk': patch
'@mastra/core': patch
---

Prevent incoming Factory messages from running under another turn’s identity. A busy session asks web and Slack users to retry when it is idle; approval buttons still work. Background notifications can retry after the current turn, and Factory’s pending-start ledger owns lifecycle kickoff retries.
