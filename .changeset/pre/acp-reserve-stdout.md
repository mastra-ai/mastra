---
'@mastra/code-sdk': patch
---

Fixed the ACP server breaking strict ACP clients when a dependency logs mid-turn. stdout now carries only JSON-RPC frames; `console.log`, `console.info` and other writes to stdout go to stderr while the server runs.
