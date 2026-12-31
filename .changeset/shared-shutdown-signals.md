---
'@mastra/deployer': patch
---

Added the graceful shutdown code that `mastra worker` processes now share with the generated server. The server shuts down the same way as before.
