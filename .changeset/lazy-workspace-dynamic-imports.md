---
'@mastra/deployer': patch
---

Fixed `mastra build` leaving workspace packages that are only loaded with `await import()` as untranspiled TypeScript. With the default `externals: true`, such a package (and the workspace packages it imports) was left external, so the build output failed when it loaded the package. These packages are now bundled and transpiled like statically imported workspace packages.
