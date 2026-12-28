---
'@mastra/deployer': patch
---

Fixed `mastra build` for an app at the workspace root that no workspace glob lists. Its `workspace:*` dependencies are now packaged as local tarballs instead of being written as registry versions, which made `npm install` fail with E404 for unpublished packages.
