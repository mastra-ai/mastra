---
'@mastra/code-sdk': patch
---

Mastra Code's ACP server now reserves stdout for the newline-delimited JSON-RPC frames. While the server is running, `console` output and other writes to stdout go to stderr instead of interleaving with the protocol stream, which made strict ACP clients reject the connection; the original stdout writer is restored once the connection closes.
