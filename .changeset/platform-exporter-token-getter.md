---
'@mastra/observability': minor
---

`MastraPlatformExporter` accepts `accessToken` as a function. It is called before every upload, so a long-lived exporter can use short-lived tokens. A batch whose getter throws is dropped and the next one still sends.
