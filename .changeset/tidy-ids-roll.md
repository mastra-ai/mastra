---
'@mastra/mongodb': patch
'@mastra/s3vectors': patch
'@mastra/deployer': patch
---

Removed direct dependencies on small helper packages. These packages now use Node.js built-ins and dependencies they already had.
