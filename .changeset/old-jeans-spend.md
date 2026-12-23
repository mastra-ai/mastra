---
'@mastra/connect': patch
---

Fixed Twitter/X tool discovery for Platform connections keyed as `x`. Configure the toolset with `providers: ["x"]` and use `MASTRA_X_CONNECTION_ID` to pin a connection. Existing `twitter_v2_*` tool names are unchanged. The unreleased integration now matches only connections keyed `x`; `twitter-v2` is not a connection alias.
