---
'@mastra/code-sdk': patch
---

Fixed notification summaries being posted twice when two dispatches overlap. The SDK's notifications storage now passes summary claims through to the configured database, so only one dispatch sends each summary.
