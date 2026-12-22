---
"@mastra/client-js": patch
---

Fixed stream events being dropped when a server frames server-sent events with CRLF (`\r\n`) or CR (`\r`) line endings, including mixed line endings, repeated blank lines, and a CRLF split across network reads.
