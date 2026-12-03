---
'@mastra/mongodb': patch
'@mastra/s3vectors': patch
'@mastra/deployer': patch
---

Dropped small helper dependencies in favor of Node.js built-ins and packages already in use, so installing these packages pulls in fewer packages.
