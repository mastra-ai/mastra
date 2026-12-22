---
'@mastra/deployer': patch
---

Fixed `mastra build` dropping side-effect imports from your own source files, such as `import './setup'` for env setup, polyfills or OpenTelemetry. Project files now keep their side effects; dependencies are still tree-shaken as before.
